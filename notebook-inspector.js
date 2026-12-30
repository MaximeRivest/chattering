'use strict';
// Structured, side-effect-free variable inspection for rat notebook kernels
// (Python, R, Julia, JavaScript) — works with any rat 0.5.1+ binary without
// polluting the user's namespace or triggering follower noise.
//
// Design boundaries:
// - Pure code generators + output parser: zero fs or child_process touches.
// - Safe path-only evaluation: parses `expr` as a read-only path (base name,
//   attributes/slots/fields, literal subscripts). Function calls, assignments,
//   and arbitrary expressions are rejected inside the kernel.
// - Namespace-clean: Python runs via `if True: exec(src, d, d)` (never sets `_`
//   or any global); R runs via `if (TRUE) local({ ...; invisible(NULL) })`;
//   Julia runs via `let ...; nothing end`; JS runs via `void (() => { ... })()`.
// - Bounded work: tables and arrays slice inside the kernel; column stats are
//   exact up to 200k rows and head-sampled beyond so multi-million-row tables
//   open instantaneously.

const INSPECT_SENTINEL = '__CHATTERING_INSPECT__:';
const MEDIA_SENTINEL = '__CHATTERING_INSPECT_MEDIA__:';
const INSPECTOR_CALLER = '__chattering_inspector__';

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** Normalize and validate an inspect request before building kernel code. */
function normalizeRequest(raw = {}) {
  const expr = String(raw.expr || '').trim();
  if (!expr || expr.length > 300 || /[\r\n]/.test(expr)) return { error: 'valid expression required' };
  const sliceIndices = Array.isArray(raw.sliceIndices)
    ? raw.sliceIndices.slice(0, 8).map(v => clampInt(v, 0, 1e9, 0))
    : [];
  const colFilter = raw.colFilter && typeof raw.colFilter === 'object' && raw.colFilter.col != null
    ? { col: String(raw.colFilter.col).slice(0, 200), query: String(raw.colFilter.query || '').slice(0, 200) }
    : null;
  return {
    expr,
    offset: clampInt(raw.offset, 0, 1e9, 0),
    limit: clampInt(raw.limit, 1, 200, 100),
    colOffset: clampInt(raw.colOffset, 0, 1e6, 0),
    colLimit: clampInt(raw.colLimit, 1, 80, 50),
    sortCol: raw.sortCol != null && raw.sortCol !== '' ? String(raw.sortCol).slice(0, 200) : null,
    sortDir: raw.sortDir === 'desc' ? 'desc' : 'asc',
    filter: String(raw.filter || '').slice(0, 200),
    colFilter,
    sliceIndices,
  };
}

/** Normalize and validate an in-memory media render request (audio WAV or image PNG). */
function normalizeMediaRequest(raw = {}) {
  const expr = String(raw.expr || '').trim();
  if (!expr || expr.length > 300 || /[\r\n]/.test(expr)) return { error: 'valid expression required' };
  const mode = raw.mode === 'image' ? 'image' : 'audio';
  const sr = clampInt(raw.sr, 4000, 192000, 24000);
  const normalize = raw.normalize === true || raw.normalize === '1' || raw.normalize === 'true';
  const cmap = ['viridis', 'magma', 'gray', 'rdbu'].includes(String(raw.cmap || '').toLowerCase())
    ? String(raw.cmap).toLowerCase()
    : 'viridis';
  const transpose = raw.transpose === true || raw.transpose === '1' || raw.transpose === 'true';
  const rawSlices = Array.isArray(raw.sliceIndices)
    ? raw.sliceIndices
    : typeof raw.slice === 'string' && raw.slice.trim()
      ? raw.slice.split(',').map(s => Number(s.trim()))
      : [];
  const sliceIndices = rawSlices.slice(0, 8).map(v => clampInt(v, 0, 1e9, 0));
  return { expr, mode, sr, normalize, cmap, transpose, sliceIndices };
}

// ── Python structured inspector ─────────────────────────────

const PY_INSPECT_BODY = `
import ast as _ast, base64 as _b64, inspect as _insp, io as _io, json as _json, math as _math, os as _os, re as _re

_SENTINEL = ${JSON.stringify(INSPECT_SENTINEL)}
_STAT_EXACT_MAX = 200000
_ARR_STAT_MAX = 5000000

def _trunc(s, n=120):
    s = str(s).replace("\\r", "").replace("\\n", "\\\\n")
    return s if len(s) <= n else s[:max(0, n - 1)] + "\\u2026"

def _safe_repr(v, n=120):
    try:
        return _trunc(repr(v), n)
    except Exception as exc:
        return f"<repr error: {exc}>"

def _fmt_num(x):
    try:
        if x is None:
            return None
        if isinstance(x, bool):
            return str(x)
        f = float(x)
        if _math.isnan(f):
            return "NaN"
        if _math.isinf(f):
            return "Inf" if f > 0 else "-Inf"
        if abs(f) >= 1e6 or (0 < abs(f) < 1e-4):
            return f"{f:.4g}"
        if f == int(f) and abs(f) < 1e12:
            return str(int(f))
        return f"{f:.6g}"
    except Exception:
        return _trunc(x, 32)

def _fmt_bytes(n):
    try:
        n = float(n)
        if n >= 1e9: return f"{n/1e9:.2f} GB"
        if n >= 1e6: return f"{n/1e6:.1f} MB"
        if n >= 1e3: return f"{n/1e3:.1f} KB"
        return f"{int(n)} B"
    except Exception:
        return None

def _is_const(node):
    if isinstance(node, _ast.Constant):
        return isinstance(node.value, (str, int, float, bool, type(None)))
    if isinstance(node, _ast.UnaryOp) and isinstance(node.op, (_ast.UAdd, _ast.USub)) and isinstance(node.operand, _ast.Constant):
        return isinstance(node.operand.value, (int, float))
    if isinstance(node, _ast.Tuple):
        return all(_is_const(e) for e in node.elts)
    if isinstance(node, _ast.Slice):
        return all(x is None or _is_const(x) for x in (node.lower, node.upper, node.step))
    return False

def _eval_const(node):
    if isinstance(node, _ast.Constant):
        return node.value
    if isinstance(node, _ast.UnaryOp):
        v = node.operand.value
        return -v if isinstance(node.op, _ast.USub) else +v
    if isinstance(node, _ast.Tuple):
        return tuple(_eval_const(e) for e in node.elts)
    if isinstance(node, _ast.Slice):
        return slice(
            None if node.lower is None else _eval_const(node.lower),
            None if node.upper is None else _eval_const(node.upper),
            None if node.step is None else _eval_const(node.step),
        )
    raise ValueError("unsafe subscript")

def _eval_safe_path(expr, ns):
    tree = _ast.parse(expr, mode="eval")
    def walk(node):
        if isinstance(node, _ast.Name):
            if node.id in ns:
                return ns[node.id]
            builtins_obj = ns.get("__builtins__")
            bdict = builtins_obj if isinstance(builtins_obj, dict) else getattr(builtins_obj, "__dict__", {})
            if node.id in bdict:
                return bdict[node.id]
            raise KeyError(node.id)
        if isinstance(node, _ast.Attribute):
            parent = walk(node.value)
            return getattr(parent, node.attr)
        if isinstance(node, _ast.Subscript):
            parent = walk(node.value)
            if not _is_const(node.slice):
                raise ValueError("only literal subscripts are allowed")
            idx = _eval_const(node.slice)
            return parent[idx]
        raise ValueError("only variable paths, attributes, and literal subscripts are allowed")
    return walk(tree.body)

def _mod_of(v):
    return getattr(type(v), "__module__", "") or ""

def _cls_of(v):
    return type(v).__name__

def _is_pandas_df(v):
    return _cls_of(v) == "DataFrame" and _mod_of(v).startswith("pandas")

def _is_pandas_series(v):
    return _cls_of(v) == "Series" and _mod_of(v).startswith("pandas")

def _is_polars_df(v):
    return _cls_of(v) == "DataFrame" and _mod_of(v).startswith("polars")

def _is_polars_series(v):
    return _cls_of(v) == "Series" and _mod_of(v).startswith("polars")

def _is_pyarrow_table(v):
    return _cls_of(v) == "Table" and _mod_of(v).startswith("pyarrow")

def _is_ndarray(v):
    return _cls_of(v) == "ndarray" and _mod_of(v).startswith("numpy")

def _is_tensor(v):
    m = _mod_of(v)
    return (m.startswith("torch") and _cls_of(v) in ("Tensor", "Parameter")) or (m.startswith("jax") and hasattr(v, "shape") and hasattr(v, "dtype"))

def _is_pil_image(v):
    return _mod_of(v).startswith("PIL.") and hasattr(v, "size") and hasattr(v, "save")

def _kind_and_preview(v):
    c = _cls_of(v)
    if _is_pandas_df(v) or _is_polars_df(v):
        sh = getattr(v, "shape", None)
        return "table", (f"{sh[0]:,} rows \\u00d7 {sh[1]:,} cols" if sh else c), True
    if _is_pyarrow_table(v):
        return "table", f"{v.num_rows:,} rows \\u00d7 {v.num_columns:,} cols", True
    if _is_pandas_series(v) or _is_polars_series(v):
        return "table", f"({len(v):,},) {getattr(v, 'dtype', '')}", True
    if _is_ndarray(v) or _is_tensor(v):
        return "array", f"shape={tuple(v.shape)} {getattr(v, 'dtype', '')}", True
    if _is_pil_image(v):
        return "image", f"{v.size[0]}\\u00d7{v.size[1]} {getattr(v, 'mode', '')}", True
    if isinstance(v, dict):
        return "mapping", f"({len(v):,} items) " + _safe_repr(v, 70), len(v) > 0
    if isinstance(v, (list, tuple, set, frozenset)):
        return "sequence", f"({len(v):,} items) " + _safe_repr(v, 70), len(v) > 0
    if isinstance(v, str):
        return ("text" if len(v) > 80 or "\\n" in v else "scalar"), _safe_repr(v, 80), len(v) > 80
    if isinstance(v, (int, float, bool, type(None), complex)):
        return "scalar", _safe_repr(v, 80), False
    if _insp.ismodule(v):
        return "module", getattr(v, "__file__", None) or _safe_repr(v, 80), True
    if callable(v):
        return "callable", _safe_repr(v, 80), False
    return "object", _safe_repr(v, 80), True

def _cell_str(x):
    if x is None:
        return ""
    try:
        if isinstance(x, float) and _math.isnan(x):
            return ""
    except Exception:
        pass
    try:
        import pandas as _pd
        if x is _pd.NA or x is _pd.NaT:
            return ""
    except Exception:
        pass
    return _trunc(x, 500)

def _source_loc(v):
    try:
        f = _insp.getfile(v)
    except Exception:
        return None
    try:
        _, ln = _insp.getsourcelines(v)
        return f"{f}:{ln}"
    except Exception:
        return f

def _inspect_pandas_df(df, req):
    import pandas as _pd
    total_rows, total_cols = int(df.shape[0]), int(df.shape[1])
    mem = None
    try:
        mem = _fmt_bytes(df.memory_usage(deep=(total_rows <= _STAT_EXACT_MAX)).sum())
    except Exception:
        pass

    work = df
    sampled_filter = False
    flt = req["filter"].strip()
    cflt = req["colFilter"]
    if cflt and cflt["query"].strip():
        col_key = None
        for c in work.columns:
            if str(c) == cflt["col"]:
                col_key = c; break
        if col_key is not None:
            q = cflt["query"].strip()
            mask = work[col_key].astype(str).str.contains(q, case=False, regex=False, na=False)
            work = work.loc[mask]
    if flt:
        if len(work) > 500000:
            work_scan = work.iloc[:500000]
            sampled_filter = True
        else:
            work_scan = work
        mask = None
        for c in work_scan.columns[:100]:
            m = work_scan[c].astype(str).str.contains(flt, case=False, regex=False, na=False)
            mask = m if mask is None else (mask | m)
        if mask is not None:
            work = work_scan.loc[mask]

    filtered_rows = int(len(work))

    sort_col = req["sortCol"]
    if sort_col is not None:
        col_key = None
        for c in work.columns:
            if str(c) == sort_col:
                col_key = c; break
        if col_key is not None:
            asc = req["sortDir"] != "desc"
            try:
                work = work.sort_values(by=col_key, ascending=asc, na_position="last", kind="mergesort")
            except Exception:
                try:
                    work = work.iloc[work[col_key].astype(str).argsort(kind="mergesort")]
                    if not asc:
                        work = work.iloc[::-1]
                except Exception:
                    pass

    off = min(req["offset"], filtered_rows)
    lim = req["limit"]
    coff = min(req["colOffset"], total_cols)
    clim = req["colLimit"]
    page = work.iloc[off : off + lim, coff : coff + clim]

    # Column metadata: compute exact stats when <= 200k rows, head-sampled above.
    stat_src = df if total_rows <= _STAT_EXACT_MAX else df.iloc[:50000]
    stats_sampled = total_rows > _STAT_EXACT_MAX
    cols_meta = []
    for c in df.columns[coff : coff + clim]:
        s = stat_src[c]
        dt = str(s.dtype)
        is_num = bool(_pd.api.types.is_numeric_dtype(s) and not _pd.api.types.is_bool_dtype(s))
        meta = {"name": str(c), "dtype": dt, "numeric": is_num, "sampled": stats_sampled}
        try: meta["nulls"] = int(s.isna().sum())
        except Exception: pass
        try: meta["unique"] = int(s.nunique(dropna=True))
        except Exception: pass
        if is_num:
            try: meta["min"] = _fmt_num(s.min())
            except Exception: pass
            try: meta["max"] = _fmt_num(s.max())
            except Exception: pass
            try: meta["mean"] = _fmt_num(s.mean())
            except Exception: pass
        cols_meta.append(meta)

    rows = []
    idx_vals = page.index.tolist()
    raw_rows = page.itertuples(index=False, name=None)
    for idx_v, tup in zip(idx_vals, raw_rows):
        rows.append({"index": _trunc(idx_v, 40), "cells": [_cell_str(x) for x in tup]})

    expr = req["expr"]
    children = []
    for c in list(df.columns)[coff : coff + clim]:
        c_path = f"{expr}[{repr(c)}]" if isinstance(c, (str, int)) else None
        children.append({
            "key": str(c),
            "path": c_path,
            "type": f"Series ({df[c].dtype})",
            "kind": "table",
            "preview": f"({total_rows:,},) {df[c].dtype}",
            "expandable": c_path is not None,
        })

    return {
        "kind": "table",
        "shape": [total_rows, total_cols],
        "size": total_rows,
        "memory": mem,
        "summary": f"{total_rows:,} rows \\u00d7 {total_cols:,} cols" + (f" · {mem}" if mem else ""),
        "table": {
            "totalRows": total_rows,
            "filteredRows": filtered_rows,
            "totalCols": total_cols,
            "offset": off,
            "limit": lim,
            "colOffset": coff,
            "colLimit": clim,
            "indexName": str(df.index.name or ""),
            "statsSampled": stats_sampled,
            "filterCapped": sampled_filter,
            "columns": cols_meta,
            "rows": rows,
        },
        "children": {"total": total_cols, "offset": coff, "limit": clim, "items": children},
    }

def _inspect_polars_df(df, req):
    import polars as _pl
    total_rows, total_cols = int(df.height), int(df.width)
    mem = None
    try: mem = _fmt_bytes(df.estimated_size())
    except Exception: pass
    work = df
    cflt = req["colFilter"]
    if cflt and cflt["query"].strip() and cflt["col"] in work.columns:
        work = work.filter(_pl.col(cflt["col"]).cast(_pl.Utf8, strict=False).str.to_lowercase().str.contains(cflt["query"].strip().lower(), literal=True))
    flt = req["filter"].strip()
    if flt:
        q = flt.lower()
        exprs = [_pl.col(c).cast(_pl.Utf8, strict=False).str.to_lowercase().str.contains(q, literal=True).fill_null(False) for c in work.columns[:100]]
        if exprs:
            work = work.filter(_pl.any_horizontal(exprs))
    filtered_rows = int(work.height)
    sort_col = req["sortCol"]
    if sort_col and sort_col in work.columns:
        work = work.sort(sort_col, descending=(req["sortDir"] == "desc"), nulls_last=True)
    off = min(req["offset"], filtered_rows)
    lim = req["limit"]
    coff = min(req["colOffset"], total_cols)
    clim = req["colLimit"]
    col_names = work.columns[coff : coff + clim]
    page = work.select(col_names).slice(off, lim)

    stat_src = df if total_rows <= _STAT_EXACT_MAX else df.head(50000)
    stats_sampled = total_rows > _STAT_EXACT_MAX
    cols_meta = []
    for c in col_names:
        s = stat_src[c]
        dt = str(s.dtype)
        is_num = bool(s.dtype.is_numeric())
        meta = {"name": c, "dtype": dt, "numeric": is_num, "sampled": stats_sampled}
        try: meta["nulls"] = int(s.null_count())
        except Exception: pass
        try: meta["unique"] = int(s.n_unique())
        except Exception: pass
        if is_num:
            try: meta["min"] = _fmt_num(s.min())
            except Exception: pass
            try: meta["max"] = _fmt_num(s.max())
            except Exception: pass
            try: meta["mean"] = _fmt_num(s.mean())
            except Exception: pass
        cols_meta.append(meta)

    rows = [{"index": str(off + i), "cells": [_cell_str(x) for x in r]} for i, r in enumerate(page.iter_rows())]
    expr = req["expr"]
    children = [{
        "key": c, "path": f"{expr}[{repr(c)}]", "type": f"Series ({df[c].dtype})",
        "kind": "table", "preview": f"({total_rows:,},) {df[c].dtype}", "expandable": True,
    } for c in col_names]
    return {
        "kind": "table", "shape": [total_rows, total_cols], "size": total_rows, "memory": mem,
        "summary": f"{total_rows:,} rows \\u00d7 {total_cols:,} cols" + (f" · {mem}" if mem else ""),
        "table": {
            "totalRows": total_rows, "filteredRows": filtered_rows, "totalCols": total_cols,
            "offset": off, "limit": lim, "colOffset": coff, "colLimit": clim,
            "indexName": "", "statsSampled": stats_sampled, "columns": cols_meta, "rows": rows,
        },
        "children": {"total": total_cols, "offset": coff, "limit": clim, "items": children},
    }

def _inspect_pyarrow_table(tbl, req):
    total_rows, total_cols = int(tbl.num_rows), int(tbl.num_columns)
    mem = _fmt_bytes(tbl.nbytes)
    off = min(req["offset"], total_rows)
    lim = req["limit"]
    coff = min(req["colOffset"], total_cols)
    clim = req["colLimit"]
    names = list(tbl.column_names)[coff : coff + clim]
    sub = tbl.select(names).slice(off, lim)
    cols_meta = [{"name": n, "dtype": str(tbl.schema.field(n).type), "numeric": any(k in str(tbl.schema.field(n).type) for k in ("int", "float", "double", "decimal")), "nulls": int(tbl.column(n).null_count)} for n in names]
    py_cols = [sub.column(i).to_pylist() for i in range(len(names))]
    n_page = len(py_cols[0]) if py_cols else 0
    rows = [{"index": str(off + i), "cells": [_cell_str(py_cols[j][i]) for j in range(len(names))]} for i in range(n_page)]
    return {
        "kind": "table", "shape": [total_rows, total_cols], "size": total_rows, "memory": mem,
        "summary": f"{total_rows:,} rows \\u00d7 {total_cols:,} cols · {mem}",
        "table": {
            "totalRows": total_rows, "filteredRows": total_rows, "totalCols": total_cols,
            "offset": off, "limit": lim, "colOffset": coff, "colLimit": clim,
            "indexName": "", "columns": cols_meta, "rows": rows,
        },
    }

def _inspect_array(v, req, ns=None):
    shape = [int(d) for d in v.shape]
    ndim = len(shape)
    size = 1
    for d in shape: size *= d
    dtype = str(getattr(v, "dtype", ""))
    device = str(getattr(v, "device", "")) if hasattr(v, "device") else ""
    mem = None
    try:
        if hasattr(v, "nbytes"): mem = _fmt_bytes(v.nbytes)
        elif hasattr(v, "element_size"): mem = _fmt_bytes(v.element_size() * size)
    except Exception:
        pass

    # Convert to numpy view safely (for torch/jax, only slice or sample).
    is_torch = _mod_of(v).startswith("torch")
    def to_np(x):
        if is_torch:
            x = x.detach()
            if hasattr(x, "is_cuda") and x.is_cuda: x = x.cpu()
            return x.numpy()
        import numpy as _np
        return _np.asarray(x)

    stats = {}
    sampled = False
    is_numeric = False
    is_float = False
    min_val = None
    max_val = None
    try:
        import numpy as _np
        if size > 0:
            if size <= _ARR_STAT_MAX:
                a = to_np(v)
            else:
                # Sample leading elements so huge GPU/RAM tensors never hang.
                sampled = True
                flat_src = v.reshape(-1)[:200000]
                a = to_np(flat_src)
            if _np.issubdtype(a.dtype, _np.number) or _np.issubdtype(a.dtype, _np.bool_):
                is_numeric = bool(_np.issubdtype(a.dtype, _np.number))
                is_float = bool(_np.issubdtype(a.dtype, _np.floating))
                af = a.astype(_np.float64, copy=False)
                nans = int(_np.isnan(af).sum())
                infs = int(_np.isinf(af).sum())
                zeros = int((af == 0).sum())
                finite = af[_np.isfinite(af)]
                stats = {"nans": nans, "infs": infs, "zeros": zeros, "sampled": sampled}
                if finite.size > 0:
                    min_val = float(finite.min())
                    max_val = float(finite.max())
                    stats["min"] = _fmt_num(min_val)
                    stats["max"] = _fmt_num(max_val)
                    stats["mean"] = _fmt_num(finite.mean())
                    stats["std"] = _fmt_num(finite.std())
    except Exception:
        pass

    # Audio & Image media capabilities for live playback / visualization.
    sq = [d for d in shape if d != 1]
    audio_capable = False
    audio_suggested = False
    audio_channels = 1
    audio_frames = 0
    if is_numeric and size >= 64:
        if len(sq) == 1 and sq[0] >= 64:
            audio_capable = True
            audio_channels = 1
            audio_frames = sq[0]
        elif len(sq) == 2 and min(sq[0], sq[1]) in (1, 2) and max(sq[0], sq[1]) >= 64:
            audio_capable = True
            audio_channels = min(sq[0], sq[1])
            audio_frames = max(sq[0], sq[1])
    if audio_capable and audio_frames >= 1000:
        name_hint = bool(_re.search(r"(?:^|[._\\[])(?:wav|audio|sound|pcm|speech|voice|clip|snd|y_hat|waveform)", req["expr"], _re.I))
        range_hint = (is_float and min_val is not None and max_val is not None and min_val >= -2.5 and max_val <= 2.5 and (max_val - min_val) > 1e-6)
        pcm_hint = ("int16" in dtype or "int32" in dtype) and audio_frames >= 4000
        audio_suggested = bool(name_hint or (range_hint and audio_frames >= 4000) or pcm_hint)

    suggested_sr = None
    if audio_capable and isinstance(ns, dict):
        for k in ("sr", "sample_rate", "sampling_rate", "fs", "SAMPLE_RATE", "SR", "AUDIO_SR", "audio_sr"):
            val_sr = ns.get(k)
            if isinstance(val_sr, (int, float)) and not isinstance(val_sr, bool) and 4000 <= val_sr <= 192000:
                suggested_sr = int(round(val_sr))
                break

    image_capable = False
    image_suggested = False
    if is_numeric and size >= 4:
        if ndim >= 2 and shape[-1] >= 2 and shape[-2] >= 2:
            image_capable = True
        elif len(sq) >= 2 and sq[-1] >= 2 and sq[-2] >= 2:
            image_capable = True
        if not audio_suggested:
            if ndim == 3 and shape[2] in (3, 4) and shape[0] >= 8 and shape[1] >= 8:
                image_suggested = True
            elif ndim == 3 and shape[0] in (3, 4) and shape[1] >= 8 and shape[2] >= 8:
                image_suggested = True
            elif ndim == 2 and shape[0] >= 16 and shape[1] >= 16 and bool(_re.search(r"(?:img|image|frame|mask|rgb|gray|photo|pic|spec|mel)", req["expr"], _re.I)):
                image_suggested = True

    # Build 2D/1D slice for grid view.
    slice_indices = list(req["sliceIndices"])
    leading = max(0, ndim - 2)
    while len(slice_indices) < leading:
        slice_indices.append(0)
    slice_indices = [max(0, min(slice_indices[i], max(0, shape[i] - 1))) for i in range(leading)]

    off = req["offset"]
    lim = min(req["limit"], 100)
    coff = req["colOffset"]
    clim = min(req["colLimit"], 40)

    slice_obj = None
    try:
        if ndim == 0:
            val0 = to_np(v).item()
            slice_obj = {"label": "()", "rowStart": 0, "colStart": 0, "totalRows": 1, "totalCols": 1, "rows": [[_fmt_num(val0)]]}
        elif ndim == 1:
            r0 = min(off, shape[0])
            r1 = min(r0 + lim, shape[0])
            sub = to_np(v[r0:r1])
            slice_obj = {
                "label": f"[{r0}:{r1}]", "rowStart": r0, "colStart": 0,
                "totalRows": shape[0], "totalCols": 1,
                "rows": [[_fmt_num(x) if isinstance(x, (int, float, bool)) else _trunc(x, 40)] for x in sub.tolist()],
            }
        else:
            r_dim, c_dim = shape[-2], shape[-1]
            r0 = min(off, r_dim)
            r1 = min(r0 + lim, r_dim)
            c0 = min(coff, c_dim)
            c1 = min(c0 + clim, c_dim)
            idx_tuple = tuple(slice_indices) + (slice(r0, r1), slice(c0, c1))
            sub = to_np(v[idx_tuple])
            lbl_parts = [str(x) for x in slice_indices] + [f"{r0}:{r1}", f"{c0}:{c1}"]
            slice_obj = {
                "label": "[" + ", ".join(lbl_parts) + "]",
                "leadingDims": shape[:leading],
                "sliceIndices": slice_indices,
                "rowStart": r0, "colStart": c0,
                "totalRows": r_dim, "totalCols": c_dim,
                "rows": [[_fmt_num(x) if isinstance(x, (int, float, bool)) else _trunc(x, 40) for x in row] for row in sub.tolist()],
            }
    except Exception:
        pass

    return {
        "kind": "array",
        "shape": shape,
        "size": size,
        "memory": mem,
        "summary": f"shape={tuple(shape)} · {dtype}" + (f" · {device}" if device else "") + (f" · {mem}" if mem else ""),
        "array": {
            "shape": shape, "ndim": ndim, "dtype": dtype, "size": size,
            "device": device, "memory": mem, "stats": stats, "slice": slice_obj,
            "audioCapable": audio_capable,
            "audioSuggested": audio_suggested,
            "audioChannels": audio_channels,
            "audioFrames": audio_frames,
            "suggestedSampleRate": suggested_sr,
            "imageCapable": image_capable,
            "imageSuggested": image_suggested,
        },
    }

def _inspect_image(img):
    w, h = img.size
    mode = getattr(img, "mode", "")
    fmt = getattr(img, "format", "") or ""
    copy = img.copy()
    copy.thumbnail((720, 720))
    buf = _io.BytesIO()
    copy.save(buf, format="PNG")
    url = "data:image/png;base64," + _b64.b64encode(buf.getvalue()).decode("ascii")
    return {
        "kind": "image",
        "shape": [h, w],
        "summary": f"{w} \\u00d7 {h} px · {mode}" + (f" ({fmt})" if fmt else ""),
        "image": {"dataUrl": url, "width": w, "height": h, "mode": mode, "format": fmt},
    }

def _inspect_children(v, req):
    expr = req["expr"]
    off = req["offset"]
    lim = req["limit"]
    flt = req["filter"].strip().lower()
    items = []
    total = 0

    if isinstance(v, dict):
        pairs = list(v.items())
        if flt:
            pairs = [(k, val) for k, val in pairs if flt in str(k).lower() or flt in _cls_of(val).lower()]
        total = len(pairs)
        for k, val in pairs[off : off + lim]:
            ck, prev, exp = _kind_and_preview(val)
            path = f"{expr}[{repr(k)}]" if isinstance(k, (str, int, float, bool, type(None))) else None
            items.append({"key": _trunc(k, 80), "path": path, "type": _cls_of(val), "kind": ck, "preview": prev, "expandable": bool(exp and path)})
    elif isinstance(v, (list, tuple)):
        if flt:
            indexed = [(i, val) for i, val in enumerate(v) if flt in str(i) or flt in _cls_of(val).lower() or flt in _safe_repr(val, 60).lower()]
        else:
            indexed = list(enumerate(v[off : off + lim], start=off))
        total = len(indexed) if flt else len(v)
        page = indexed[off : off + lim] if flt else indexed
        for i, val in page:
            ck, prev, exp = _kind_and_preview(val)
            path = f"{expr}[{i}]"
            items.append({"key": f"[{i}]", "path": path, "type": _cls_of(val), "kind": ck, "preview": prev, "expandable": bool(exp)})
    elif isinstance(v, (set, frozenset)):
        vals = list(v)
        total = len(vals)
        for i, val in enumerate(vals[off : off + lim], start=off):
            ck, prev, _ = _kind_and_preview(val)
            items.append({"key": f"#{i}", "path": None, "type": _cls_of(val), "kind": ck, "preview": prev, "expandable": False})
    else:
        # Object / dataclass / NamedTuple / module attributes
        names = []
        if _insp.ismodule(v):
            names = sorted(n for n in dir(v) if not n.startswith("_"))
        else:
            seen = set()
            if hasattr(v, "_fields") and isinstance(getattr(v, "_fields", None), tuple):
                for n in v._fields:
                    if n not in seen: seen.add(n); names.append(n)
            d = getattr(v, "__dict__", None)
            if isinstance(d, dict):
                for n in sorted(d.keys()):
                    if not n.startswith("_") and n not in seen: seen.add(n); names.append(n)
            for cls in type(v).__mro__:
                slots = getattr(cls, "__slots__", ())
                if isinstance(slots, str): slots = (slots,)
                for n in slots:
                    if not n.startswith("_") and n not in seen: seen.add(n); names.append(n)
        if flt:
            names = [n for n in names if flt in n.lower()]
        total = len(names)
        for n in names[off : off + lim]:
            try:
                val = getattr(v, n)
                ck, prev, exp = _kind_and_preview(val)
                path = f"{expr}.{n}" if n.isidentifier() else None
                items.append({"key": n, "path": path, "type": _cls_of(val), "kind": ck, "preview": prev, "expandable": bool(exp and path)})
            except Exception as exc:
                items.append({"key": n, "path": None, "type": "error", "kind": "scalar", "preview": f"<{exc}>", "expandable": False})
    return {"total": total, "offset": off, "limit": lim, "items": items}

_AUDIO_EXTS = {".wav", ".mp3", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".weba"}
_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".svg", ".ico"}
_VIDEO_EXTS = {".mp4", ".m4v", ".webm", ".ogv", ".mov"}

def _media_kind_for(p):
    ext = _os.path.splitext(p)[1].lower()
    if ext in _AUDIO_EXTS: return "audio"
    if ext in _IMAGE_EXTS: return "image"
    if ext in _VIDEO_EXTS: return "video"
    if ext == ".pdf": return "pdf"
    return "file"

def _inspect_file_ref(raw_path, allow_any_existing=False):
    try:
        s = _os.fspath(raw_path)
    except Exception:
        return None
    if not isinstance(s, str) or not s or len(s) > 512 or "\\n" in s or "\\r" in s or "\\x00" in s:
        return None
    ext = _os.path.splitext(s)[1].lower()
    mk = _media_kind_for(s)
    if not allow_any_existing and mk == "file":
        return None
    try:
        abs_p = _os.path.abspath(s)
        if not _os.path.isfile(abs_p):
            return None
        sz = _os.path.getsize(abs_p)
    except Exception:
        return None
    return {
        "kind": "file",
        "size": sz,
        "summary": f"{_os.path.basename(abs_p)} · {_fmt_bytes(sz) or ''}".rstrip(" ·"),
        "file": {
            "path": abs_p,
            "rel": s,
            "name": _os.path.basename(abs_p),
            "mediaKind": mk,
            "size": sz,
            "sizeText": _fmt_bytes(sz),
        },
    }

def _run_inspect(req, ns):
    expr = req["expr"]
    try:
        v = _eval_safe_path(expr, ns)
    except Exception as exc:
        return {"found": False, "expr": expr, "error": str(exc)}

    cls = _cls_of(v)
    mod = _mod_of(v)
    out = {
        "found": True,
        "expr": expr,
        "lang": "py",
        "type": cls,
        "module": mod,
        "repr": _safe_repr(v, 4000),
    }

    if _is_pandas_df(v):
        out.update(_inspect_pandas_df(v, req))
    elif _is_polars_df(v):
        out.update(_inspect_polars_df(v, req))
    elif _is_pyarrow_table(v):
        out.update(_inspect_pyarrow_table(v, req))
    elif _is_pandas_series(v):
        out.update(_inspect_pandas_df(v.to_frame(name=str(v.name if v.name is not None else "value")), req))
        out["type"] = "Series"
    elif _is_polars_series(v):
        out.update(_inspect_polars_df(v.to_frame(), req))
        out["type"] = "Series"
    elif _is_ndarray(v) or _is_tensor(v):
        out.update(_inspect_array(v, req, ns))
    elif _is_pil_image(v):
        out.update(_inspect_image(v))
    elif isinstance(v, _os.PathLike):
        fref = _inspect_file_ref(v, allow_any_existing=True)
        if fref:
            out.update(fref)
        else:
            out["kind"] = "scalar"
            out["summary"] = _trunc(_os.fspath(v), 120)
    elif isinstance(v, dict):
        out["kind"] = "mapping"
        out["size"] = len(v)
        out["summary"] = f"{len(v):,} items"
        out["children"] = _inspect_children(v, req)
    elif isinstance(v, (list, tuple, set, frozenset)):
        out["kind"] = "sequence"
        out["size"] = len(v)
        out["summary"] = f"{len(v):,} items"
        out["children"] = _inspect_children(v, req)
    elif isinstance(v, str):
        fref = _inspect_file_ref(v, allow_any_existing=False)
        if fref:
            out.update(fref)
            return out
        lines_n = v.count("\\n") + 1
        is_json = False
        s_trim = v.strip()
        if len(v) <= 200000 and ((s_trim.startswith("{") and s_trim.endswith("}")) or (s_trim.startswith("[") and s_trim.endswith("]"))):
            try:
                _json.loads(s_trim)
                is_json = True
            except Exception:
                pass
        out["kind"] = "text" if (len(v) > 80 or lines_n > 1 or is_json) else "scalar"
        out["size"] = len(v)
        out["summary"] = f"{len(v):,} chars · {lines_n:,} lines" + (" · JSON" if is_json else "")
        out["text"] = {"value": v[:32768], "length": len(v), "lines": lines_n, "truncated": len(v) > 32768, "isJson": is_json}
    elif isinstance(v, (int, float, bool, type(None), complex, bytes, bytearray)):
        out["kind"] = "scalar"
        if isinstance(v, (bytes, bytearray)):
            out["size"] = len(v)
            out["summary"] = f"{len(v):,} bytes"
        else:
            out["summary"] = _safe_repr(v, 120)
    elif _insp.ismodule(v):
        out["kind"] = "module"
        out["summary"] = getattr(v, "__file__", None) or cls
        out["source"] = getattr(v, "__file__", None)
        out["doc"] = (_insp.getdoc(v) or "")[:8000]
        out["children"] = _inspect_children(v, req)
    elif callable(v):
        out["kind"] = "callable"
        try: out["signature"] = str(_insp.signature(v))
        except Exception: pass
        out["source"] = _source_loc(v)
        out["doc"] = (_insp.getdoc(v) or "")[:12000]
        out["summary"] = (out.get("signature") or cls)
    else:
        out["kind"] = "object"
        out["summary"] = _safe_repr(v, 120)
        out["source"] = _source_loc(type(v))
        out["doc"] = (_insp.getdoc(v) or "")[:6000]
        out["children"] = _inspect_children(v, req)
        try:
            meths = [m for m in dir(v) if not m.startswith("_") and callable(getattr(v, m, None))]
            if meths: out["methods"] = meths[:60]
        except Exception:
            pass
    return out

print(_SENTINEL + _json.dumps(_run_inspect(_req, _ns), ensure_ascii=False))
`;

function buildPythonInspectCode(req) {
  // Single `if True:` statement — kernel.py takes its `exec` branch, so `_` is
  // never overwritten, and the lambda binds `_d` locally so zero names leak
  // into the user's namespace. JSON-decode `_req` inside Python so JSON
  // `null`/`true`/`false` translate cleanly.
  return `if True:\n    (lambda _d: exec(${JSON.stringify(PY_INSPECT_BODY)}, _d, _d))({"__builtins__": __builtins__, "_ns": globals(), "_req": __import__("json").loads(${JSON.stringify(JSON.stringify(req))})})\n`;
}

// ── R structured inspector ──────────────────────────────────

function buildRInspectCode(req) {
  const reqJson = JSON.stringify(req);
  return `if (TRUE) local({
  req <- jsonlite::fromJSON(${JSON.stringify(reqJson)}, simplifyVector = TRUE)
  expr_str <- req$expr
  sentinel <- ${JSON.stringify(INSPECT_SENTINEL)}
  trunc_s <- function(s, n = 120L) {
    s <- gsub("[\\r\\n]+", " ", paste(as.character(s), collapse = " "))
    if (nchar(s, type = "chars", allowNA = TRUE) > n) paste0(substr(s, 1L, n - 1L), "\\u2026") else s
  }
  fmt_num <- function(x) {
    if (length(x) == 0L || is.na(x)) return(NULL)
    if (is.nan(x)) return("NaN")
    if (is.infinite(x)) return(if (x > 0) "Inf" else "-Inf")
    trimws(formatC(as.numeric(x), digits = 6, format = "g"))
  }
  safe_path <- function(e) {
    if (is.name(e) || is.atomic(e)) return(TRUE)
    if (!is.call(e)) return(FALSE)
    f <- as.character(e[[1L]])
    if (!f %in% c("$", "@", "::", ":::", "[[", "[")) return(FALSE)
    all(vapply(as.list(e)[-1L], safe_path, TRUE))
  }
  emit <- function(obj) {
    cat(sentinel, as.character(jsonlite::toJSON(obj, auto_unbox = TRUE, null = "null", na = "null", digits = NA)), "\\n", sep = "")
    invisible(NULL)
  }
  parsed <- tryCatch(str2lang(expr_str), error = function(e) NULL)
  if (is.null(parsed) || !safe_path(parsed)) {
    return(emit(list(found = FALSE, expr = expr_str, error = "only variable paths and literal subscripts are allowed")))
  }
  val <- tryCatch(eval(parsed, envir = .GlobalEnv), error = function(e) structure(list(msg = conditionMessage(e)), class = "__inspect_err"))
  if (inherits(val, "__inspect_err")) {
    return(emit(list(found = FALSE, expr = expr_str, error = val$msg)))
  }
  cls <- paste(class(val), collapse = ", ")
  kind_preview <- function(v) {
    if (is.data.frame(v)) return(list(kind = "table", prev = sprintf("%d rows \\u00d7 %d cols", nrow(v), ncol(v)), exp = TRUE))
    if (is.matrix(v) || is.array(v)) return(list(kind = "array", prev = sprintf("dim=(%s) %s", paste(dim(v), collapse = ", "), typeof(v)), exp = TRUE))
    if (is.list(v)) return(list(kind = "mapping", prev = sprintf("(%d items)", length(v)), exp = length(v) > 0L))
    if (is.function(v)) return(list(kind = "callable", prev = trunc_s(paste(deparse(args(v)), collapse = " "), 80L), exp = FALSE))
    if (is.atomic(v) && length(v) > 1L) return(list(kind = "sequence", prev = sprintf("[%d] %s", length(v), trunc_s(paste(utils::head(v, 5), collapse = ", "), 60L)), exp = TRUE))
    list(kind = "scalar", prev = trunc_s(paste(utils::capture.output(utils::str(v, give.attr = FALSE)), collapse = " "), 80L), exp = FALSE)
  }
  out <- list(found = TRUE, expr = expr_str, lang = "r", type = cls)

  if (is.data.frame(val)) {
    nr <- nrow(val); nc <- ncol(val)
    df <- as.data.frame(val, stringsAsFactors = FALSE)
    work <- df
    cflt <- req$colFilter
    if (is.list(cflt) && !is.null(cflt$col) && nzchar(cflt$query) && cflt$col %in% names(work)) {
      keep <- grepl(cflt$query, as.character(work[[cflt$col]]), fixed = TRUE, ignore.case = TRUE)
      keep[is.na(keep)] <- FALSE
      work <- work[keep, , drop = FALSE]
    }
    flt <- trimws(as.character(req$filter))
    if (nzchar(flt) && nrow(work) > 0L) {
      keep <- rep(FALSE, nrow(work))
      for (cn in utils::head(names(work), 100L)) {
        hit <- grepl(flt, as.character(work[[cn]]), ignore.case = TRUE)
        hit[is.na(hit)] <- FALSE
        keep <- keep | hit
      }
      work <- work[keep, , drop = FALSE]
    }
    filtered <- nrow(work)
    if (!is.null(req$sortCol) && nzchar(req$sortCol) && req$sortCol %in% names(work) && filtered > 1L) {
      ord <- order(work[[req$sortCol]], decreasing = identical(req$sortDir, "desc"), na.last = TRUE)
      work <- work[ord, , drop = FALSE]
    }
    off <- min(as.integer(req$offset), filtered)
    lim <- as.integer(req$limit)
    coff <- min(as.integer(req$colOffset), nc)
    clim <- as.integer(req$colLimit)
    c_idx <- if (nc > 0L && coff < nc) seq.int(coff + 1L, min(nc, coff + clim)) else integer(0)
    r_idx <- if (filtered > 0L && off < filtered) seq.int(off + 1L, min(filtered, off + lim)) else integer(0)
    stat_src <- if (nr <= 200000L) df else df[seq_len(min(nr, 50000L)), , drop = FALSE]
    cols_meta <- lapply(c_idx, function(j) {
      nm <- names(df)[j]; col <- stat_src[[j]]
      is_num <- is.numeric(col) && !is.factor(col)
      m <- list(name = nm, dtype = paste(class(col), collapse = "/"), numeric = is_num, nulls = sum(is.na(col)), unique = length(unique(col[!is.na(col)])))
      if (is_num && any(!is.na(col))) {
        m$min <- fmt_num(min(col, na.rm = TRUE))
        m$max <- fmt_num(max(col, na.rm = TRUE))
        m$mean <- fmt_num(mean(col, na.rm = TRUE))
      }
      m
    })
    rnames <- rownames(work)
    rows <- lapply(r_idx, function(i) {
      cells <- vapply(c_idx, function(j) {
        v <- work[[j]][i]
        if (is.na(v)) "" else trunc_s(v, 500L)
      }, "")
      list(index = if (!is.null(rnames)) rnames[i] else as.character(i), cells = as.list(cells))
    })
    children <- lapply(c_idx, function(j) {
      nm <- names(df)[j]
      p <- if (grepl("^[A-Za-z.][A-Za-z0-9_.]*$", nm)) paste0(expr_str, "$", nm) else paste0(expr_str, "[[", jsonlite::toJSON(nm, auto_unbox = TRUE), "]]")
      list(key = nm, path = p, type = paste(class(df[[j]]), collapse = "/"), kind = "sequence", preview = sprintf("[%d] %s", nr, paste(class(df[[j]]), collapse = "/")), expandable = TRUE)
    })
    out$kind <- "table"
    out$shape <- list(nr, nc)
    out$size <- nr
    out$summary <- sprintf("%d rows \\u00d7 %d cols", nr, nc)
    out$repr <- paste(utils::capture.output(utils::str(val, give.attr = FALSE, list.len = 40L)), collapse = "\\n")
    out$table <- list(totalRows = nr, filteredRows = filtered, totalCols = nc, offset = off, limit = lim, colOffset = coff, colLimit = clim, indexName = "", statsSampled = nr > 200000L, columns = cols_meta, rows = rows)
    out$children <- list(total = nc, offset = coff, limit = clim, items = children)
  } else if (is.matrix(val) || is.array(val)) {
    dm <- as.integer(dim(val))
    nd <- length(dm); sz <- length(val)
    stats <- list()
    if (is.numeric(val) && sz > 0L) {
      samp <- if (sz <= 5000000L) val else val[seq_len(200000L)]
      fin <- samp[is.finite(samp)]
      stats <- list(nans = sum(is.nan(samp) | is.na(samp)), infs = sum(is.infinite(samp)), zeros = sum(fin == 0), sampled = sz > 5000000L)
      if (length(fin) > 0L) { stats$min <- fmt_num(min(fin)); stats$max <- fmt_num(max(fin)); stats$mean <- fmt_num(mean(fin)); stats$std <- fmt_num(stats::sd(fin)) }
    }
    off <- min(as.integer(req$offset), dm[1L]); lim <- min(as.integer(req$limit), 100L)
    coff <- if (nd >= 2L) min(as.integer(req$colOffset), dm[2L]) else 0L
    clim <- min(as.integer(req$colLimit), 40L)
    r_idx <- if (off < dm[1L]) seq.int(off + 1L, min(dm[1L], off + lim)) else integer(0)
    c_idx <- if (nd >= 2L && coff < dm[2L]) seq.int(coff + 1L, min(dm[2L], coff + clim)) else integer(0)
    mat <- if (nd == 2L) val[r_idx, c_idx, drop = FALSE] else matrix(val[r_idx], ncol = 1L)
    rows <- lapply(seq_len(nrow(mat)), function(i) as.list(vapply(seq_len(ncol(mat)), function(j) if (is.na(mat[i, j])) "" else trunc_s(mat[i, j], 40L), "")))
    out$kind <- "array"; out$shape <- as.list(dm); out$size <- sz
    out$summary <- sprintf("dim=(%s) · %s", paste(dm, collapse = ", "), typeof(val))
    out$repr <- paste(utils::capture.output(utils::str(val, give.attr = FALSE)), collapse = "\\n")
    aud_cap <- is.numeric(val) && sz >= 64L && ((nd == 1L) || (nd == 2L && min(dm[1L], dm[2L]) <= 2L && max(dm[1L], dm[2L]) >= 64L))
    img_cap <- is.numeric(val) && nd >= 2L && dm[1L] >= 2L && dm[2L] >= 2L
    out$array <- list(shape = as.list(dm), ndim = nd, dtype = typeof(val), size = sz, stats = stats, audioCapable = aud_cap, audioSuggested = FALSE, imageCapable = img_cap, imageSuggested = FALSE, slice = list(label = sprintf("[%d:%d, %d:%d]", off + 1L, off + length(r_idx), coff + 1L, coff + length(c_idx)), rowStart = off, colStart = coff, totalRows = dm[1L], totalCols = if (nd >= 2L) dm[2L] else 1L, rows = rows))
  } else if (is.list(val) || is.environment(val) || isS4(val)) {
    out$kind <- if (isS4(val)) "object" else "mapping"
    nms <- if (isS4(val)) methods::slotNames(val) else if (is.environment(val)) ls(val) else names(val)
    n <- if (isS4(val) || is.environment(val)) length(nms) else length(val)
    off <- min(as.integer(req$offset), n); lim <- as.integer(req$limit)
    idxs <- if (off < n) seq.int(off + 1L, min(n, off + lim)) else integer(0)
    items <- lapply(idxs, function(i) {
      if (isS4(val)) {
        nm <- nms[i]; el <- methods::slot(val, nm); kp <- kind_preview(el)
        list(key = nm, path = paste0(expr_str, "@", nm), type = paste(class(el), collapse = ", "), kind = kp$kind, preview = kp$prev, expandable = kp$exp)
      } else if (is.environment(val)) {
        nm <- nms[i]; el <- get(nm, envir = val); kp <- kind_preview(el)
        list(key = nm, path = paste0(expr_str, "$", nm), type = paste(class(el), collapse = ", "), kind = kp$kind, preview = kp$prev, expandable = kp$exp)
      } else {
        nm <- if (!is.null(nms) && nzchar(nms[i])) nms[i] else paste0("[[", i, "]]")
        el <- val[[i]]; kp <- kind_preview(el)
        p <- if (!is.null(nms) && nzchar(nms[i]) && grepl("^[A-Za-z.][A-Za-z0-9_.]*$", nms[i])) paste0(expr_str, "$", nms[i]) else paste0(expr_str, "[[", i, "]]")
        list(key = nm, path = p, type = paste(class(el), collapse = ", "), kind = kp$kind, preview = kp$prev, expandable = kp$exp)
      }
    })
    out$size <- n; out$summary <- sprintf("%d items", n)
    out$repr <- paste(utils::capture.output(utils::str(val, give.attr = FALSE, list.len = 40L)), collapse = "\\n")
    out$children <- list(total = n, offset = off, limit = lim, items = items)
  } else if (is.function(val)) {
    out$kind <- "callable"
    txt <- paste(utils::capture.output(print(val)), collapse = "\\n")
    out$signature <- trunc_s(paste(deparse(args(val)), collapse = " "), 120L)
    out$summary <- out$signature; out$repr <- txt; out$doc <- txt
  } else if (is.numeric(val) && length(val) >= 256L) {
    sz <- length(val)
    samp <- if (sz <= 5000000L) val else val[seq_len(200000L)]
    fin <- samp[is.finite(samp)]
    stats <- list(nans = sum(is.nan(samp) | is.na(samp)), infs = sum(is.infinite(samp)), zeros = sum(fin == 0), sampled = sz > 5000000L)
    if (length(fin) > 0L) { stats$min <- fmt_num(min(fin)); stats$max <- fmt_num(max(fin)); stats$mean <- fmt_num(mean(fin)); stats$std <- fmt_num(stats::sd(fin)) }
    off <- min(as.integer(req$offset), sz); lim <- min(as.integer(req$limit), 100L)
    r_idx <- if (off < sz) seq.int(off + 1L, min(sz, off + lim)) else integer(0)
    rows <- lapply(r_idx, function(i) list(if (is.na(val[i])) "" else trunc_s(val[i], 40L)))
    aud_sug <- sz >= 1000L && (grepl("(wav|audio|sound|pcm|speech|voice|clip|snd)", expr_str, ignore.case = TRUE) || (length(fin) > 0L && sz >= 4000L && min(fin) >= -2.5 && max(fin) <= 2.5 && (max(fin) - min(fin)) > 1e-6))
    out$kind <- "array"; out$shape <- list(sz); out$size <- sz
    out$summary <- sprintf("(%d,) · %s", sz, typeof(val))
    out$repr <- paste(utils::capture.output(utils::str(val, give.attr = FALSE)), collapse = "\\n")
    out$array <- list(shape = list(sz), ndim = 1L, dtype = typeof(val), size = sz, stats = stats, audioCapable = TRUE, audioSuggested = aud_sug, audioChannels = 1L, audioFrames = sz, imageCapable = FALSE, imageSuggested = FALSE, slice = list(label = sprintf("[%d:%d]", off + 1L, off + length(r_idx)), rowStart = off, colStart = 0L, totalRows = sz, totalCols = 1L, rows = rows))
  } else if (is.atomic(val) && length(val) > 1L) {
    n <- length(val); off <- min(as.integer(req$offset), n); lim <- as.integer(req$limit)
    idxs <- if (off < n) seq.int(off + 1L, min(n, off + lim)) else integer(0)
    items <- lapply(idxs, function(i) list(key = paste0("[", i, "]"), path = paste0(expr_str, "[[", i, "]]"), type = typeof(val), kind = "scalar", preview = if (is.na(val[i])) "NA" else trunc_s(val[i], 80L), expandable = FALSE))
    out$kind <- "sequence"; out$size <- n
    out$summary <- sprintf("%d elements · %s", n, cls)
    out$repr <- paste(utils::capture.output(utils::str(val, give.attr = FALSE)), collapse = "\\n")
    out$children <- list(total = n, offset = off, limit = lim, items = items)
  } else if (is.character(val) && length(val) == 1L && !is.na(val) && (nchar(val) > 80L || grepl("\\n", val, fixed = TRUE))) {
    out$kind <- "text"; out$size <- nchar(val)
    lns <- length(strsplit(val, "\\n", fixed = TRUE)[[1L]])
    out$summary <- sprintf("%d chars · %d lines", nchar(val), lns)
    out$repr <- substr(val, 1L, 4000L)
    out$text <- list(value = substr(val, 1L, 32768L), length = nchar(val), lines = lns, truncated = nchar(val) > 32768L, isJson = FALSE)
  } else {
    out$kind <- "scalar"
    out$repr <- paste(utils::capture.output(print(val)), collapse = "\\n")
    out$summary <- trunc_s(out$repr, 120L)
  }
  emit(out)
})`;
}

// ── Julia structured inspector (zero external packages!) ────

function buildJuliaInspectCode(req) {
  return `let
    _sent = ${JSON.stringify(INSPECT_SENTINEL)}
    _expr = ${JSON.stringify(req.expr)}
    _off = ${req.offset}
    _lim = ${req.limit}
    _coff = ${req.colOffset}
    _clim = ${req.colLimit}
    _sort_col = ${req.sortCol == null ? 'nothing' : JSON.stringify(req.sortCol)}
    _sort_desc = ${req.sortDir === 'desc' ? 'true' : 'false'}
    _flt = lowercase(strip(${JSON.stringify(req.filter)}))
    _je(s::AbstractString) = string('"', replace(s, "\\\\" => "\\\\\\\\", "\\"" => "\\\\\\\"", "\\n" => "\\\\n", "\\r" => "\\\\r", "\\t" => "\\\\t"), '"')
    _jv(x::Nothing) = "null"
    _jv(x::Missing) = "null"
    _jv(x::Bool) = x ? "true" : "false"
    _jv(x::Integer) = string(x)
    _jv(x::AbstractFloat) = isfinite(x) ? string(x) : "null"
    _jv(x::AbstractString) = _je(x)
    _jv(x::Symbol) = _je(String(x))
    _jv(x::AbstractVector) = "[" * join([_jv(e) for e in x], ",") * "]"
    _jv(x::Tuple) = "[" * join([_jv(e) for e in x], ",") * "]"
    _jv(x::AbstractDict) = "{" * join([_je(string(k)) * ":" * _jv(v) for (k, v) in x], ",") * "}"
    _jv(x) = _je(string(x))
    _trunc(s, n=120) = begin
        t = replace(string(s), '\\r' => "", '\\n' => "\\\\n")
        length(t) <= n ? t : first(t, max(0, n - 1)) * "\\u2026"
    end
    _safe(ex) = begin
        ex isa Symbol && return true
        ex isa Union{Number,String,QuoteNode} && return true
        ex isa Expr || return false
        if ex.head == :. && length(ex.args) == 2
            return _safe(ex.args[1]) && ex.args[2] isa QuoteNode
        elseif ex.head == :ref
            return all(_safe, ex.args)
        end
        false
    end
    _ex = try Meta.parse(_expr) catch; nothing end
    if _ex === nothing || !_safe(_ex)
        println(_sent, _jv(Dict("found" => false, "expr" => _expr, "error" => "only variable paths and literal subscripts are allowed")))
    else
        _ok = true
        _v = nothing
        _err = ""
        try
            _v = Core.eval(Main, _ex)
        catch e
            _ok = false
            _err = sprint(showerror, e)
        end
        if !_ok
            println(_sent, _jv(Dict("found" => false, "expr" => _expr, "error" => _err)))
        else
            _tp = string(typeof(_v))
            _repr = _trunc(sprint(show, MIME"text/plain"(), _v; context = IOContext(devnull, :limit => true)), 4000)
            _out = Dict{String,Any}("found" => true, "expr" => _expr, "lang" => "jl", "type" => _tp, "repr" => _repr)
            _is_df = occursin("DataFrame", _tp) && hasmethod(propertynames, Tuple{typeof(_v)})
            if _is_df
                _cols = [string(c) for c in propertynames(_v)]
                _nc = length(_cols)
                _nr = _nc > 0 ? length(getproperty(_v, Symbol(_cols[1]))) : 0
                _idxs = collect(1:_nr)
                if !isempty(_flt) && _nr > 0
                    _idxs = [i for i in _idxs if any(occursin(_flt, lowercase(string(getproperty(_v, Symbol(c))[i]))) for c in _cols[1:min(_nc, 60)])]
                end
                if _sort_col !== nothing && _sort_col in _cols && length(_idxs) > 1
                    _sc = getproperty(_v, Symbol(_sort_col))
                    try
                        sort!(_idxs; by = i -> ismissing(_sc[i]) ? "" : _sc[i], rev = _sort_desc)
                    catch
                        sort!(_idxs; by = i -> string(_sc[i]), rev = _sort_desc)
                    end
                end
                _filt = length(_idxs)
                _o = min(_off, _filt); _co = min(_coff, _nc)
                _cslice = _cols[(_co+1):min(_nc, _co+_clim)]
                _rslice = _idxs[(_o+1):min(_filt, _o+_lim)]
                _cmeta = [begin
                    col = getproperty(_v, Symbol(c))
                    isnum = eltype(col) <: Union{Missing, Number}
                    Dict{String,Any}("name" => c, "dtype" => string(eltype(col)), "numeric" => isnum, "nulls" => count(ismissing, col))
                end for c in _cslice]
                _rows = [Dict("index" => string(i), "cells" => [_trunc(getproperty(_v, Symbol(c))[i], 500) for c in _cslice]) for i in _rslice]
                _out["kind"] = "table"; _out["shape"] = [_nr, _nc]; _out["size"] = _nr
                _out["summary"] = string(_nr, " rows \\u00d7 ", _nc, " cols")
                _out["table"] = Dict("totalRows" => _nr, "filteredRows" => _filt, "totalCols" => _nc, "offset" => _o, "limit" => _lim, "colOffset" => _co, "colLimit" => _clim, "indexName" => "", "columns" => _cmeta, "rows" => _rows)
            elseif _v isa AbstractArray
                _sh = collect(size(_v)); _sz = length(_v); _nd = ndims(_v)
                _out["kind"] = "array"; _out["shape"] = _sh; _out["size"] = _sz
                _out["summary"] = string("size=", size(_v), " · ", eltype(_v))
                _stats = Dict{String,Any}()
                if eltype(_v) <: Real && _sz > 0
                    _fin = [Float64(x) for x in Iterators.take(_v, 200000) if isfinite(x)]
                    if !isempty(_fin)
                        _m = sum(_fin) / length(_fin)
                        _stats["min"] = string(minimum(_fin)); _stats["max"] = string(maximum(_fin))
                        _stats["mean"] = string(round(_m; sigdigits = 6))
                    end
                end
                _r0 = min(_off, _sh[1]); _r1 = min(_r0 + min(_lim, 100), _sh[1])
                _c0 = _nd >= 2 ? min(_coff, _sh[2]) : 0
                _c1 = _nd >= 2 ? min(_c0 + min(_clim, 40), _sh[2]) : 1
                _rows = _nd == 1 ? [[_trunc(_v[i], 40)] for i in (_r0+1):_r1] : [[_trunc(_v[i, j], 40) for j in (_c0+1):_c1] for i in (_r0+1):_r1]
                _out["array"] = Dict("shape" => _sh, "ndim" => _nd, "dtype" => string(eltype(_v)), "size" => _sz, "stats" => _stats, "slice" => Dict("label" => string("[", _r0+1, ":", _r1, _nd >= 2 ? string(", ", _c0+1, ":", _c1) : "", "]"), "rowStart" => _r0, "colStart" => _c0, "totalRows" => _sh[1], "totalCols" => _nd >= 2 ? _sh[2] : 1, "rows" => _rows))
            elseif _v isa AbstractDict
                _pairs = collect(_v); _n = length(_pairs); _o = min(_off, _n)
                _items = [Dict("key" => _trunc(k, 80), "path" => (k isa Union{AbstractString,Integer} ? string(_expr, "[", repr(k), "]") : nothing), "type" => string(typeof(val)), "kind" => "scalar", "preview" => _trunc(val, 80), "expandable" => val isa Union{AbstractDict,AbstractArray,NamedTuple}) for (k, val) in _pairs[(_o+1):min(_n, _o+_lim)]]
                _out["kind"] = "mapping"; _out["size"] = _n; _out["summary"] = string(_n, " items")
                _out["children"] = Dict("total" => _n, "offset" => _o, "limit" => _lim, "items" => _items)
            elseif _v isa NamedTuple || _v isa Tuple
                _n = length(_v); _o = min(_off, _n)
                _ks = _v isa NamedTuple ? [string(k) for k in keys(_v)] : [string("[", i, "]") for i in 1:_n]
                _items = [begin
                    val = _v[i]
                    p = _v isa NamedTuple ? string(_expr, ".", _ks[i]) : string(_expr, "[", i, "]")
                    Dict("key" => _ks[i], "path" => p, "type" => string(typeof(val)), "kind" => "scalar", "preview" => _trunc(val, 80), "expandable" => val isa Union{AbstractDict,AbstractArray,NamedTuple,Tuple})
                end for i in (_o+1):min(_n, _o+_lim)]
                _out["kind"] = _v isa NamedTuple ? "mapping" : "sequence"; _out["size"] = _n; _out["summary"] = string(_n, " items")
                _out["children"] = Dict("total" => _n, "offset" => _o, "limit" => _lim, "items" => _items)
            elseif _v isa Function
                _out["kind"] = "callable"; _out["summary"] = _tp
                _out["doc"] = sprint(show, MIME"text/plain"(), methods(_v))
            elseif _v isa AbstractString && (length(_v) > 80 || occursin('\\n', _v))
                _out["kind"] = "text"; _out["size"] = length(_v); _out["summary"] = string(length(_v), " chars")
                _out["text"] = Dict("value" => first(_v, 32768), "length" => length(_v), "lines" => count(==('\\n'), _v) + 1, "truncated" => length(_v) > 32768, "isJson" => false)
            else
                _fns = fieldnames(typeof(_v))
                if !isempty(_fns) && !(_v isa Number) && !(_v isa Bool)
                    _items = [begin
                        val = getfield(_v, f)
                        Dict("key" => string(f), "path" => string(_expr, ".", f), "type" => string(typeof(val)), "kind" => "scalar", "preview" => _trunc(val, 80), "expandable" => true)
                    end for f in _fns]
                    _out["kind"] = "object"; _out["summary"] = _trunc(_v, 100)
                    _out["children"] = Dict("total" => length(_items), "offset" => 0, "limit" => length(_items), "items" => _items)
                else
                    _out["kind"] = "scalar"; _out["summary"] = _trunc(_v, 120)
                end
            end
            println(_sent, _jv(_out))
        end
    end
    nothing
end`;
}

// ── JavaScript structured inspector ─────────────────────────

function buildJsInspectCode(req) {
  return `void (() => {
  const req = ${JSON.stringify(req)};
  const sent = ${JSON.stringify(INSPECT_SENTINEL)};
  const trunc = (s, n = 120) => { const t = String(s).replace(/[\\r\\n]+/g, ' '); return t.length <= n ? t : t.slice(0, n - 1) + '\\u2026'; };
  const emit = o => { try { console.log(sent + JSON.stringify(o)); } catch (e) { console.log(sent + JSON.stringify({ found: false, expr: req.expr, error: String(e.message) })); } };
  // Strict safe path parser: ident(.ident | [int] | ["str"] | ['str'])*
  const steps = [];
  let s = req.expr.trim();
  const rootM = s.match(/^([A-Za-z_$][\\w$]*)/);
  if (!rootM) return emit({ found: false, expr: req.expr, error: 'only variable paths and literal subscripts are allowed' });
  const rootName = rootM[1];
  let idx = rootM[0].length;
  while (idx < s.length) {
    if (s[idx] === '.') {
      const m = s.slice(idx + 1).match(/^([A-Za-z_$][\\w$]*)/);
      if (!m) return emit({ found: false, expr: req.expr, error: 'unsafe path' });
      steps.push(m[1]); idx += 1 + m[0].length;
    } else if (s[idx] === '[') {
      const m = s.slice(idx).match(/^\\[(?:(-?\\d+)|"([^"\\\\]*)"|'([^'\\\\]*)')\\]/);
      if (!m) return emit({ found: false, expr: req.expr, error: 'unsafe subscript' });
      steps.push(m[1] != null ? Number(m[1]) : (m[2] ?? m[3]));
      idx += m[0].length;
    } else return emit({ found: false, expr: req.expr, error: 'unsafe expression' });
  }
  let val;
  try {
    val = globalThis[rootName];
    if (val === undefined && !(rootName in globalThis)) return emit({ found: false, expr: req.expr, error: rootName + ' not found' });
    for (const k of steps) val = val instanceof Map ? val.get(k) : val[k];
  } catch (e) { return emit({ found: false, expr: req.expr, error: String(e.message) }); }
  const typeOf = v => v === null ? 'null' : Array.isArray(v) ? 'Array' : typeof v === 'object' ? (v.constructor?.name || 'Object') : typeof v;
  const kindPrev = v => {
    if (Array.isArray(v)) return ['sequence', '(' + v.length + ' items)', v.length > 0];
    if (v instanceof Map) return ['mapping', '(' + v.size + ' entries)', v.size > 0];
    if (v instanceof Set) return ['sequence', '(' + v.size + ' items)', v.size > 0];
    if (v && typeof v === 'object') return ['mapping', '{' + Object.keys(v).slice(0, 5).join(', ') + '}', Object.keys(v).length > 0];
    return ['scalar', trunc(v, 80), false];
  };
  const out = { found: true, expr: req.expr, lang: 'js', type: typeOf(val) };
  try { out.repr = trunc(typeof val === 'object' && val !== null ? JSON.stringify(val, null, 2) : String(val), 4000); } catch { out.repr = String(val); }
  if (Array.isArray(val) && val.length > 0 && val.slice(0, 5).every(r => r && typeof r === 'object' && !Array.isArray(r))) {
    const colSet = new Set();
    for (const r of val.slice(0, 200)) for (const k of Object.keys(r)) colSet.add(k);
    const cols = [...colSet];
    let rowsAll = val.map((r, i) => ({ i, r }));
    const q = (req.filter || '').trim().toLowerCase();
    if (q) rowsAll = rowsAll.filter(({ r }) => cols.some(c => String(r[c] ?? '').toLowerCase().includes(q)));
    if (req.sortCol && cols.includes(req.sortCol)) {
      const dir = req.sortDir === 'desc' ? -1 : 1;
      rowsAll.sort((a, b) => {
        const x = a.r[req.sortCol], y = b.r[req.sortCol];
        if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
        return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y))) * dir;
      });
    }
    const off = Math.min(req.offset, rowsAll.length), coff = Math.min(req.colOffset, cols.length);
    const cslice = cols.slice(coff, coff + req.colLimit);
    const rslice = rowsAll.slice(off, off + req.limit);
    out.kind = 'table'; out.shape = [val.length, cols.length]; out.size = val.length;
    out.summary = val.length + ' rows \\u00d7 ' + cols.length + ' cols';
    out.table = {
      totalRows: val.length, filteredRows: rowsAll.length, totalCols: cols.length,
      offset: off, limit: req.limit, colOffset: coff, colLimit: req.colLimit, indexName: '',
      columns: cslice.map(c => ({ name: c, dtype: typeof val[0][c], numeric: val.slice(0, 50).every(r => r[c] == null || typeof r[c] === 'number') })),
      rows: rslice.map(({ i, r }) => ({ index: String(i), cells: cslice.map(c => r[c] == null ? '' : trunc(typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c], 500)) })),
    };
  } else if (Array.isArray(val)) {
    const off = Math.min(req.offset, val.length);
    out.kind = 'sequence'; out.size = val.length; out.summary = val.length + ' items';
    out.children = { total: val.length, offset: off, limit: req.limit, items: val.slice(off, off + req.limit).map((v, i) => { const [k, p, e] = kindPrev(v); return { key: '[' + (off + i) + ']', path: req.expr + '[' + (off + i) + ']', type: typeOf(v), kind: k, preview: p, expandable: e }; }) };
  } else if (val && typeof val === 'object') {
    const entries = val instanceof Map ? [...val.entries()] : val instanceof Set ? [...val].map((v, i) => ['#' + i, v]) : Object.entries(val);
    const q = (req.filter || '').trim().toLowerCase();
    const filt = q ? entries.filter(([k]) => String(k).toLowerCase().includes(q)) : entries;
    const off = Math.min(req.offset, filt.length);
    out.kind = val instanceof Set ? 'sequence' : 'mapping'; out.size = entries.length; out.summary = entries.length + ' items';
    out.children = { total: filt.length, offset: off, limit: req.limit, items: filt.slice(off, off + req.limit).map(([k, v]) => { const [kd, p, e] = kindPrev(v); const path = val instanceof Set ? null : /^[A-Za-z_$][\\w$]*$/.test(String(k)) ? req.expr + '.' + k : req.expr + '[' + JSON.stringify(k) + ']'; return { key: String(k), path, type: typeOf(v), kind: kd, preview: p, expandable: Boolean(e && path) }; }) };
  } else if (typeof val === 'function') {
    out.kind = 'callable'; out.summary = 'function ' + (val.name || '(anonymous)'); out.doc = String(val);
  } else if (typeof val === 'string' && (val.length > 80 || val.includes('\\n'))) {
    out.kind = 'text'; out.size = val.length; out.summary = val.length + ' chars';
    out.text = { value: val.slice(0, 32768), length: val.length, lines: val.split('\\n').length, truncated: val.length > 32768, isJson: false };
  } else {
    out.kind = 'scalar'; out.summary = trunc(val, 120);
  }
  emit(out);
})();`;
}

// ── In-memory Media Rendering (Audio WAV + Image/Heatmap PNG) ──────────────

const PY_MEDIA_BODY = `
import ast as _ast, base64 as _b64, io as _io, json as _json, math as _math, struct as _struct, wave as _wave, zlib as _zlib

_SENTINEL = ${JSON.stringify(MEDIA_SENTINEL)}

def _is_const(node):
    if isinstance(node, _ast.Constant):
        return isinstance(node.value, (str, int, float, bool, type(None)))
    if isinstance(node, _ast.UnaryOp) and isinstance(node.op, (_ast.UAdd, _ast.USub)) and isinstance(node.operand, _ast.Constant):
        return isinstance(node.operand.value, (int, float))
    if isinstance(node, _ast.Tuple):
        return all(_is_const(e) for e in node.elts)
    if isinstance(node, _ast.Slice):
        return all(x is None or _is_const(x) for x in (node.lower, node.upper, node.step))
    return False

def _eval_const(node):
    if isinstance(node, _ast.Constant): return node.value
    if isinstance(node, _ast.UnaryOp):
        v = node.operand.value
        return -v if isinstance(node.op, _ast.USub) else +v
    if isinstance(node, _ast.Tuple): return tuple(_eval_const(e) for e in node.elts)
    if isinstance(node, _ast.Slice):
        return slice(None if node.lower is None else _eval_const(node.lower), None if node.upper is None else _eval_const(node.upper), None if node.step is None else _eval_const(node.step))
    raise ValueError("unsafe subscript")

def _eval_safe_path(expr, ns):
    tree = _ast.parse(expr, mode="eval")
    def walk(node):
        if isinstance(node, _ast.Name):
            if node.id in ns: return ns[node.id]
            raise KeyError(node.id)
        if isinstance(node, _ast.Attribute): return getattr(walk(node.value), node.attr)
        if isinstance(node, _ast.Subscript):
            parent = walk(node.value)
            if not _is_const(node.slice): raise ValueError("only literal subscripts are allowed")
            return parent[_eval_const(node.slice)]
        raise ValueError("only variable paths, attributes, and literal subscripts are allowed")
    return walk(tree.body)

def _to_np(v):
    import numpy as _np
    mod = getattr(type(v), "__module__", "") or ""
    if mod.startswith("torch"):
        v = v.detach()
        if hasattr(v, "is_cuda") and v.is_cuda: v = v.cpu()
        return v.numpy()
    return _np.asarray(v)

def _encode_png(rgb_u8):
    # Pure-stdlib PNG encoder for (H, W, 3) or (H, W, 4) uint8 numpy array.
    h, w, ch = rgb_u8.shape
    color_type = 6 if ch == 4 else 2
    raw = b"".join(b"\\x00" + rgb_u8[y].tobytes() for y in range(h))
    def chunk(tag, data):
        return _struct.pack("!I", len(data)) + tag + data + _struct.pack("!I", _zlib.crc32(tag + data) & 0xffffffff)
    ihdr = _struct.pack("!IIBBBBB", w, h, 8, color_type, 0, 0, 0)
    return b"\\x89PNG\\r\\n\\x1a\\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", _zlib.compress(raw, 6)) + chunk(b"IEND", b"")

def _make_lut(name):
    import numpy as _np
    stops = {
        "viridis": [(0.0, 68, 1, 84), (0.25, 59, 82, 139), (0.5, 33, 145, 140), (0.75, 94, 201, 98), (1.0, 253, 231, 37)],
        "magma": [(0.0, 0, 0, 4), (0.25, 81, 18, 124), (0.5, 183, 55, 121), (0.75, 252, 137, 97), (1.0, 252, 253, 191)],
        "gray": [(0.0, 0, 0, 0), (1.0, 255, 255, 255)],
        "rdbu": [(0.0, 33, 102, 172), (0.25, 103, 169, 207), (0.5, 247, 247, 247), (0.75, 239, 138, 98), (1.0, 178, 24, 43)],
    }.get(name, [(0.0, 68, 1, 84), (0.5, 33, 145, 140), (1.0, 253, 231, 37)])
    xs = _np.linspace(0.0, 1.0, 256)
    xp = [s[0] for s in stops]
    r = _np.interp(xs, xp, [s[1] for s in stops])
    g = _np.interp(xs, xp, [s[2] for s in stops])
    b = _np.interp(xs, xp, [s[3] for s in stops])
    return _np.stack([r, g, b], axis=-1).clip(0, 255).astype(_np.uint8)

def _render_audio(v, req):
    import numpy as _np
    a = _to_np(v)
    if not _np.issubdtype(a.dtype, _np.number):
        return {"found": False, "error": f"expected numeric array, got {a.dtype}"}
    a = _np.squeeze(a)
    if a.ndim == 0:
        return {"found": False, "error": "scalar value cannot be played as audio"}
    if a.ndim == 1:
        channels = 1
        data = a[:, None]
    elif a.ndim == 2:
        if a.shape[0] in (1, 2) and a.shape[1] >= a.shape[0]:
            data = a.T
        elif a.shape[1] in (1, 2):
            data = a
        else:
            return {"found": False, "error": f"shape {tuple(a.shape)} is not 1- or 2-channel audio"}
        channels = int(data.shape[1])
    else:
        return {"found": False, "error": f"shape {tuple(a.shape)} has too many dimensions for audio"}

    sr = int(req["sr"])
    max_frames = min(int(data.shape[0]), sr * 300)
    truncated = int(data.shape[0]) > max_frames
    data = data[:max_frames]

    if _np.issubdtype(data.dtype, _np.integer):
        if data.dtype == _np.int16:
            f = data.astype(_np.float32) / 32768.0
        elif data.dtype == _np.int32:
            f = data.astype(_np.float32) / 2147483648.0
        elif data.dtype == _np.uint8:
            f = (data.astype(_np.float32) - 128.0) / 128.0
        else:
            f = data.astype(_np.float32)
    else:
        f = data.astype(_np.float32, copy=False)

    f = _np.nan_to_num(f, nan=0.0, posinf=1.0, neginf=-1.0)
    peak = float(_np.max(_np.abs(f))) if f.size else 0.0
    if req["normalize"] and peak > 1e-9:
        f = f * (0.95 / peak)
    elif peak > 1.0:
        f = _np.clip(f, -1.0, 1.0)

    pcm = _np.round(f * 32767.0).clip(-32768, 32767).astype("<i2")
    buf = _io.BytesIO()
    with _wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm.tobytes())
    raw = buf.getvalue()
    return {
        "found": True,
        "mime": "audio/wav",
        "b64": _b64.b64encode(raw).decode("ascii"),
        "sampleRate": sr,
        "channels": channels,
        "frames": int(max_frames),
        "duration": round(max_frames / float(sr), 3),
        "truncated": truncated,
    }

def _render_image(v, req):
    import numpy as _np
    mod = getattr(type(v), "__module__", "") or ""
    if mod.startswith("PIL.") and hasattr(v, "save"):
        cp = v.copy()
        cp.thumbnail((1024, 1024))
        buf = _io.BytesIO()
        cp.save(buf, format="PNG")
        return {"found": True, "mime": "image/png", "b64": _b64.b64encode(buf.getvalue()).decode("ascii"), "width": cp.size[0], "height": cp.size[1]}

    a = _to_np(v)
    if not (_np.issubdtype(a.dtype, _np.number) or _np.issubdtype(a.dtype, _np.bool_)):
        return {"found": False, "error": f"expected numeric array, got {a.dtype}"}

    # Detect RGB / RGBA images in HWC or CHW before slicing.
    rgb_img = None
    if a.ndim == 3 and a.shape[2] in (3, 4) and a.shape[0] >= 4 and a.shape[1] >= 4:
        rgb_img = a
    elif a.ndim == 3 and a.shape[0] in (3, 4) and a.shape[1] >= 4 and a.shape[2] >= 4:
        rgb_img = _np.transpose(a, (1, 2, 0))
    elif a.ndim == 4 and a.shape[1] in (3, 4) and a.shape[2] >= 4 and a.shape[3] >= 4:
        bidx = req["sliceIndices"][0] if req["sliceIndices"] else 0
        bidx = max(0, min(bidx, a.shape[0] - 1))
        rgb_img = _np.transpose(a[bidx], (1, 2, 0))
    elif a.ndim == 4 and a.shape[3] in (3, 4) and a.shape[1] >= 4 and a.shape[2] >= 4:
        bidx = req["sliceIndices"][0] if req["sliceIndices"] else 0
        bidx = max(0, min(bidx, a.shape[0] - 1))
        rgb_img = a[bidx]

    if rgb_img is not None:
        if req["transpose"]:
            rgb_img = _np.transpose(rgb_img, (1, 0, 2))
        h, w = rgb_img.shape[0], rgb_img.shape[1]
        step = max(1, (max(h, w) + 1023) // 1024)
        if step > 1: rgb_img = rgb_img[::step, ::step]
        if rgb_img.dtype == _np.uint8:
            u8 = _np.ascontiguousarray(rgb_img)
        else:
            f = _np.nan_to_num(rgb_img.astype(_np.float32), nan=0.0, posinf=1.0, neginf=0.0)
            lo, hi = float(f.min()), float(f.max())
            if lo >= -1.05 and hi <= 1.05 and lo < -0.05:
                f = (f + 1.0) * 0.5 * 255.0
            elif hi <= 1.05 and lo >= -0.05:
                f = f * 255.0
            elif hi > 255.0 or lo < 0.0:
                span = (hi - lo) if hi > lo else 1.0
                f = (f - lo) / span * 255.0
            u8 = _np.ascontiguousarray(f.clip(0, 255).astype(_np.uint8))
        png = _encode_png(u8)
        return {"found": True, "mime": "image/png", "b64": _b64.b64encode(png).decode("ascii"), "width": int(u8.shape[1]), "height": int(u8.shape[0]), "isRgb": True}

    # 2-D matrix or N-D slice -> colormapped heatmap PNG.
    if a.ndim < 2:
        return {"found": False, "error": f"shape {tuple(a.shape)} needs at least 2 dimensions for image view"}
    leading = a.ndim - 2
    sidx = list(req["sliceIndices"])
    while len(sidx) < leading: sidx.append(0)
    idx_t = tuple(max(0, min(sidx[i], a.shape[i] - 1)) for i in range(leading))
    mat = a[idx_t] if leading > 0 else a
    if req["transpose"]:
        mat = mat.T
    h, w = mat.shape[0], mat.shape[1]
    step_y = max(1, (h + 1023) // 1024)
    step_x = max(1, (w + 1023) // 1024)
    if step_y > 1 or step_x > 1:
        mat = mat[::step_y, ::step_x]
    f = mat.astype(_np.float32, copy=False)
    finite = f[_np.isfinite(f)]
    if finite.size == 0:
        norm = _np.zeros_like(f)
    elif req["cmap"] == "rdbu":
        bound = float(_np.max(_np.abs(finite)))
        norm = (f / bound) * 0.5 + 0.5 if bound > 1e-12 else _np.full_like(f, 0.5)
    else:
        lo, hi = float(_np.percentile(finite, 1)), float(_np.percentile(finite, 99))
        if hi <= lo:
            lo, hi = float(finite.min()), float(finite.max())
        span = (hi - lo) if hi > lo else 1.0
        norm = (f - lo) / span
    norm = _np.nan_to_num(norm, nan=0.0, posinf=1.0, neginf=0.0).clip(0.0, 1.0)
    idx_u8 = _np.round(norm * 255.0).astype(_np.uint8)
    lut = _make_lut(req["cmap"])
    rgb = _np.ascontiguousarray(lut[idx_u8])
    png = _encode_png(rgb)
    return {"found": True, "mime": "image/png", "b64": _b64.b64encode(png).decode("ascii"), "width": int(rgb.shape[1]), "height": int(rgb.shape[0]), "isRgb": False}

def _run_media(req, ns):
    try:
        v = _eval_safe_path(req["expr"], ns)
    except Exception as exc:
        return {"found": False, "error": str(exc)}
    if req["mode"] == "image":
        return _render_image(v, req)
    return _render_audio(v, req)

print(_SENTINEL + _json.dumps(_run_media(_req, _ns), ensure_ascii=False))
`;

function buildPythonMediaCode(req) {
  return `if True:\n    (lambda _d: exec(${JSON.stringify(PY_MEDIA_BODY)}, _d, _d))({"__builtins__": __builtins__, "_ns": globals(), "_req": __import__("json").loads(${JSON.stringify(JSON.stringify(req))})})\n`;
}

function buildRMediaCode(req) {
  return `if (TRUE) local({
  req <- jsonlite::fromJSON(${JSON.stringify(JSON.stringify(req))}, simplifyVector = TRUE)
  sentinel <- ${JSON.stringify(MEDIA_SENTINEL)}
  safe_path <- function(e) {
    if (is.name(e) || is.atomic(e)) return(TRUE)
    if (!is.call(e)) return(FALSE)
    op <- as.character(e[[1L]])[1L]
    if (op %in% c("$", "@", "::", ":::")) return(safe_path(e[[2L]]) && is.name(e[[3L]]))
    if (op %in% c("[", "[[")) return(safe_path(e[[2L]]) && all(vapply(as.list(e)[-(1:2)], function(a) is.atomic(a) || (is.call(a) && as.character(a[[1L]])[1L] %in% c("-", "+") && length(a) == 2L && is.numeric(a[[2L]])), TRUE)))
    FALSE
  }
  emit <- function(obj) { cat(sentinel, jsonlite::toJSON(obj, auto_unbox = TRUE, null = "null"), "\\n", sep = ""); invisible(NULL) }
  parsed <- tryCatch(parse(text = req$expr), error = function(e) e)
  if (inherits(parsed, "error") || length(parsed) != 1L || !safe_path(parsed[[1L]])) return(emit(list(found = FALSE, error = "only variable paths and literal subscripts are allowed")))
  val <- tryCatch(eval(parsed[[1L]], envir = .GlobalEnv), error = function(e) e)
  if (inherits(val, "error")) return(emit(list(found = FALSE, error = conditionMessage(val))))
  if (identical(req$mode, "audio")) {
    if (!is.numeric(val)) return(emit(list(found = FALSE, error = "expected numeric vector or matrix")))
    sr <- as.integer(req$sr)
    if (is.matrix(val)) {
      if (nrow(val) <= 2L && ncol(val) >= nrow(val)) val <- t(val)
      ch <- as.integer(min(2L, ncol(val)))
      mat <- val[, seq_len(ch), drop = FALSE]
    } else {
      ch <- 1L
      mat <- matrix(as.numeric(val), ncol = 1L)
    }
    n <- min(nrow(mat), sr * 300L)
    truncated <- nrow(mat) > n
    mat <- mat[seq_len(n), , drop = FALSE]
    mat[!is.finite(mat)] <- 0
    peak <- if (length(mat) > 0L) max(abs(mat)) else 0
    if (isTRUE(req$normalize) && peak > 1e-9) mat <- mat * (0.95 / peak)
    else if (peak > 1) mat <- pmax(-1, pmin(1, mat))
    interleaved <- as.integer(round(as.vector(t(mat)) * 32767))
    interleaved <- pmax(-32768L, pmin(32767L, interleaved))
    data_bytes <- length(interleaved) * 2L
    con <- rawConnection(raw(0), "wb")
    on.exit(close(con), add = TRUE)
    writeChar("RIFF", con, eos = NULL); writeBin(as.integer(36L + data_bytes), con, size = 4L, endian = "little")
    writeChar("WAVEfmt ", con, eos = NULL); writeBin(16L, con, size = 4L, endian = "little")
    writeBin(1L, con, size = 2L, endian = "little"); writeBin(ch, con, size = 2L, endian = "little")
    writeBin(sr, con, size = 4L, endian = "little"); writeBin(as.integer(sr * ch * 2L), con, size = 4L, endian = "little")
    writeBin(as.integer(ch * 2L), con, size = 2L, endian = "little"); writeBin(16L, con, size = 2L, endian = "little")
    writeChar("data", con, eos = NULL); writeBin(as.integer(data_bytes), con, size = 4L, endian = "little")
    writeBin(interleaved, con, size = 2L, endian = "little")
    raw_wav <- rawConnectionValue(con)
    return(emit(list(found = TRUE, mime = "audio/wav", b64 = jsonlite::base64_enc(raw_wav), sampleRate = sr, channels = ch, frames = n, duration = round(n / sr, 3), truncated = truncated)))
  }
  if (!is.matrix(val) || !is.numeric(val)) return(emit(list(found = FALSE, error = "expected numeric matrix for image view")))
  m <- if (isTRUE(req$transpose)) t(val) else val
  tf <- tempfile(fileext = ".png")
  on.exit(unlink(tf), add = TRUE)
  grDevices::png(tf, width = min(900L, max(240L, ncol(m) * 4L)), height = min(700L, max(200L, nrow(m) * 4L)))
  graphics::par(mar = c(0, 0, 0, 0))
  pal <- if (identical(req$cmap, "gray")) grDevices::gray.colors(256) else grDevices::hcl.colors(256, if (identical(req$cmap, "rdbu")) "Blue-Red 3" else if (identical(req$cmap, "magma")) "Inferno" else "Viridis")
  graphics::image(t(m[nrow(m):1L, , drop = FALSE]), col = pal, axes = FALSE, useRaster = TRUE)
  grDevices::dev.off()
  raw_png <- readBin(tf, "raw", file.info(tf)$size)
  emit(list(found = TRUE, mime = "image/png", b64 = jsonlite::base64_enc(raw_png), width = ncol(m), height = nrow(m), isRgb = FALSE))
})`;
}

function buildMediaCode(runtime, req) {
  if (runtime === 'py') return buildPythonMediaCode(req);
  if (runtime === 'r') return buildRMediaCode(req);
  return null;
}

function parseMediaOutput(out) {
  const lines = String(out || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = lines[i].indexOf(MEDIA_SENTINEL);
    if (idx >= 0) {
      try { return JSON.parse(lines[i].slice(idx + MEDIA_SENTINEL.length)); } catch { return null; }
    }
  }
  return null;
}

/** Build the kernel code snippet for `runtime` ('py' | 'r' | 'jl' | 'js'), or null if unsupported. */
function buildInspectCode(runtime, req) {
  if (runtime === 'py') return buildPythonInspectCode(req);
  if (runtime === 'r') return buildRInspectCode(req);
  if (runtime === 'jl') return buildJuliaInspectCode(req);
  if (runtime === 'js') return buildJsInspectCode(req);
  return null;
}

/** Extract the structured JSON payload emitted by `buildInspectCode`. */
function parseInspectOutput(out) {
  const lines = String(out || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = lines[i].indexOf(INSPECT_SENTINEL);
    if (idx >= 0) {
      try { return JSON.parse(lines[i].slice(idx + INSPECT_SENTINEL.length)); } catch { return null; }
    }
  }
  return null;
}

/** Fallback structured response built from plain `rat look --at <expr>` text. */
function fromLookText(expr, runtime, text) {
  const raw = String(text || '').replace(/\s+$/, '');
  if (!raw || raw.endsWith(': not found')) {
    return { found: false, expr, lang: runtime, error: `${expr}: not found` };
  }
  const firstLine = raw.split('\n')[0] || '';
  const m = firstLine.match(/^[^:]+:\s*([^\s(]+)(?:\s+(.*))?$/);
  return {
    found: true,
    expr,
    lang: runtime,
    kind: 'text',
    type: m ? m[1] : '',
    summary: m && m[2] ? m[2] : firstLine,
    repr: raw,
    text: { value: raw, length: raw.length, lines: raw.split('\n').length, truncated: false, isJson: false },
    fallback: true,
  };
}

module.exports = {
  INSPECT_SENTINEL,
  MEDIA_SENTINEL,
  INSPECTOR_CALLER,
  normalizeRequest,
  normalizeMediaRequest,
  buildInspectCode,
  parseInspectOutput,
  buildMediaCode,
  parseMediaOutput,
  fromLookText,
};
