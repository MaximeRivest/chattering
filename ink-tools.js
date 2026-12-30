'use strict';
// Shared by Pi and the stdio bridge. Only load the renderer when a note is
// actually requested. No file access by the tool: the hub checks the actor.
const path = require('node:path');
const location = {
  path: { type: 'string', description: 'Existing .ink.svg note, absolute or relative to this project.' },
};
const region = {
  ...location,
  page: { type: 'integer', minimum: 1, description: '1-based, default 1.' },
  box: {
    type: 'array',
    items: { type: 'number' },
    minItems: 4,
    maxItems: 4,
    description: 'Crop in note units [left,top,width,height]; y down. Canvas coordinates can be negative.',
  },
};
const draft = { type: 'string', description: 'Most recent draft ID, returned by ink_draw.' };
const vector = (min, max = min) => ({ type: 'array', items: { type: 'number' }, minItems: min, maxItems: max });
const transform = {
  ...vector(2, 4),
  description:
    '[dx,dy,scale,rotationDegrees] scales and rotates around origin then translates. Width stays in note units.',
};
const shape = {
  type: 'object',
  additionalProperties: false,
  properties: {
    d: { type: 'string' },
    circle: vector(3),
    ellipse: vector(4),
    rect: vector(4),
    points: { type: 'array', items: vector(2, 3) },
    stroke: { type: 'string' },
    width: { type: 'number' },
    pen: { type: 'string', enum: require('./ink-format').PEN_ORDER },
    brush: { type: 'object', additionalProperties: false, properties: Object.fromEntries(
      Object.entries(require('./ink-format').BRUSH_RANGES).map(([k,[minimum,maximum]])=>[k,{type:'number',minimum,maximum}])) },
    fill: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 }] },
    transform,
  },
};
const definitions = [
  [
    'ink_view',
    'See a handwritten note as a PNG. Labels mark the first stroke in each estimated group; returns exact stroke ranges, boxes and selection tickets. Use before drawing instead of reading SVG.',
    region,
    [],
  ],
  [
    'ink_select',
    'Highlight whole pen strokes in red. Use box for strokes fully inside, or strokes + revision from ink_view. Returns a selection ticket for replacement. No changes.',
    {
      ...region,
      strokes: { type: 'string', description: 'One-based ranges, e.g. 3,5-9' },
      revision: { type: 'string' },
    },
    [],
  ],
  [
    'ink_draw',
    'Stage editable ink; instantly visible as a draft, never saved until ink_apply. Put path, selection and transform before shapes. For live drawing send successive parts with draft to append; each returns a NEW draft ID. If stopped, do not restart without permission. Returns PNG unless quick.',
    {
      ...region,
      shapes: {
        type: 'array',
        items: shape,
        maxItems: 256,
        description:
          'Ordered objects, e.g. {"d":"M0 0 Q50 60 100 0","width":3}, {"circle":[50,40,20],"fill":"#ef3322"}. Use one of d (SVG path incl curves, arcs, Z), circle [cx,cy,r], ellipse [cx,cy,rx,ry], rect [x,y,w,h], points [[x,y,pressure 0..1 optional],...]. Optional stroke (ink by default, none or #rrggbb), width, pen (see enum), brush (opacity, pressure and grain for textured pens), fill (ink, hex or two hex colours for a vertical gradient; holes even-odd), transform. [] with selection erases.',
      },
      transform,
      selection: {
        type: 'string',
        description: 'Only when replacing existing ink: exact selection ticket from ink_view or ink_select.',
      },
      draft,
      revise: {
        type: 'boolean',
        description: 'Replace rather than append draft geometry. Keeps previous selection unless changed.',
      },
      quick: { type: 'boolean', description: 'Skip returned preview image, e.g. for intermediate parts.' },
    },
    ['shapes'],
  ],
  [
    'ink_preview',
    'Render the proposed page as SVG pen centre lines, including recent pen edits and excluding lines being replaced, without saving.',
    { ...location, draft, box: region.box },
    ['draft'],
  ],
  [
    'ink_apply',
    'Save the last preview in one reversible edit (draft), discard it (draft and cancel:true), or reverse an applied drawing (undo ID alone). Never retry a stopped draft.',
    { ...location, draft, cancel: { type: 'boolean' }, undo: { type: 'string' } },
    [],
  ],
];
const tools = definitions.map(([name, description, properties, required]) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required: ['path', ...required], additionalProperties: false },
  annotations: {
    readOnlyHint: ['ink_view', 'ink_select', 'ink_preview'].includes(name),
    destructiveHint: name === 'ink_apply',
    openWorldHint: false,
  },
}));
const note =
  'For .ink.svg notes use ink_view and ink_select, then ink_draw in small live parts, ink_preview if needed and ink_apply. Use the latest draft ID. Stop if the user cancels. Do not rewrite the file.';
function available(access) {
  if (access === 'full') return tools;
  return tools.filter((t) => t.annotations.readOnlyHint && t.name !== 'ink_preview');
}
async function execute(name, args, { cwd, access, post, transient = false, snapshot }) {
  if (!available(access).some((t) => t.name === name)) throw new Error('Ink changes require edit permission.');
  if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('Name a note.');
  const file = path.resolve(cwd, args.path),
    call = (op, extra = {}) => post({ op, path: file, ...extra });
  let result = {},
    image;
  if (name === 'ink_apply') {
    if (!!args.undo === !!args.draft || (args.undo && args.cancel))
      throw new Error('Supply either a draft or undo ID.');
    result = await call(args.undo ? 'undo' : args.cancel ? 'cancel' : 'apply', { draft: args.draft, undo: args.undo });
  } else {
    const F = require('./ink-format'),
      pictures = require('./ink-picture');
    const index = (args.page ?? 1) - 1;
    if (name !== 'ink_preview') {
      const source = snapshot?.source || (await call('read'));
      const { sha } = source;
      const current = snapshot?.note || F.parse(source.text);
      if (snapshot) {
        snapshot.note = current;
        snapshot.source = source;
      }
      if (!Number.isInteger(index) || !current.pages[index]) throw new Error('No such page.');
      if (name === 'ink_draw') {
        const ids = args.selection === undefined ? undefined : pictures.resolveTicket(current, index, args.selection);
        const lines = require('./ink-geometry').compile(args.shapes, args.transform);
        result = await call('stage', {
          created: current.created,
          layout: current.layout,
          page: index,
          lines,
          ids,
          draft: args.draft,
          append: !args.revise,
          transient,
        });
      } else {
        const selected = name === 'ink_select' ? pictures.select(current, index, args, sha) : undefined;
        const view = await pictures.picture(current, index, { box: args.box, selected, labels: !selected });
        result = { revision: sha, ...view.info };
        // Surface recognized handwriting & structured semantic line mappings when present.
        if (name === 'ink_view') {
          const p = current.pages[index];
          const S = require('./ink-semantics');
          const sem = p.semantics && F.validSemantics(p.semantics) ? p.semantics : null;
          const plain = String(p.text || '').trim();
          if (plain || sem) {
            const keyToIdx = new Map(p.strokes.map((st, idx) => [F.strokeKey(st, index), idx]));
            const reading = {
              text: plain,
              fresh: sem ? S.isFresh(p, index) : false,
              ...(sem && sem.updatedAt ? { updatedAt: sem.updatedAt } : {}),
              ...(sem && sem.engine ? { engine: sem.engine } : {}),
              ...(sem && sem.summary ? { summary: sem.summary } : {}),
              ...(sem && Array.isArray(sem.todos) && sem.todos.length ? { todos: sem.todos } : {}),
            };
            if (sem && Array.isArray(sem.lines) && sem.lines.length) {
              reading.lines = sem.lines.slice(0, 64).map(ln => {
                const indices = (ln.strokes || []).map(k => keyToIdx.get(k)).filter(i => i != null).sort((a, b) => a - b);
                return {
                  id: ln.id,
                  text: ln.text || '',
                  kind: ln.kind || 'text',
                  box: ln.box,
                  ...(indices.length ? { strokes: pictures.numbers(indices), selection: pictures.ticket(current, index, indices) } : {}),
                };
              });
            }
            result.reading = reading;
          }
        }
        image = view.image;
      }
    }
    if (name === 'ink_preview' || (name === 'ink_draw' && !args.quick)) {
      try {
        const preview = await call('preview', { draft: result.draft || args.draft });
        const proposed = F.parse(preview.text);
        if (preview.cleared && !proposed.pages[preview.page - 1]) proposed.pages[preview.page - 1] = F.blankPage();
        const view = await pictures.picture(proposed, preview.page - 1, { box: args.box });
        result = { ...result, ...view.info, draft: preview.draft };
        image = view.image;
      } catch (e) {
        if (!result.draft) throw e;
        result.previewError = e.message;
      }
    }
  }
  const content = [{ type: 'text', text: JSON.stringify(result) }];
  if (image) content.push({ type: 'image', data: image, mimeType: 'image/png' });
  return { content, details: result };
}
module.exports = { tools, available, execute, note };
