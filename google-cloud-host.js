'use strict';
// Google Cloud without a key (design/114): Gemini on Vertex AI, on a
// person's own Google sign-in. An organisation may forbid API keys (Bigspin
// does); Google's answer is to sign in: `gcloud auth application-default
// login` leaves a file that renews short-lived passes, and Pi's
// `google-vertex` provider reads such a file (with a project and a place).
//
// This runs as the person (person-ops.js 'google.*'): their own gcloud,
// their own folder. Chattering keeps this sign-in apart from the
// computer's everyday one (~/.config/gcloud), so signing in here as a work
// account leaves a personal one as it was:
//
//   <config>/chattering/google-cloud/
//     gcloud/                 gcloud's own folder for this sign-in
//     credentials.json        what Pi reads: the sign-in, the project that
//                             pays, and, when set, the service account it
//                             acts as (then its passes can do only what
//                             that account may)
//     settings.json           { project, location, serviceAccount }
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const host = require('./harness/guest-host.js');

const PROJECT = /^[a-z][a-z0-9-]{4,29}$/;
const LOCATION = /^[a-z][a-z0-9-]{1,30}$/;
const SERVICE_ACCOUNT = /^[a-z0-9-]{1,64}@[a-z0-9.-]+\.gserviceaccount\.com$/;

const configHome = (env = process.env) => (env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config'));
const dirOf = env => path.join(configHome(env), 'chattering', 'google-cloud');
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function gcloudBin(env = process.env) { return host.which(env.CHATTERING_GCLOUD || 'gcloud', env); }
const loginFile = env => path.join(dirOf(env), 'gcloud', 'application_default_credentials.json');
const credentialsFile = env => path.join(dirOf(env), 'credentials.json');

// What is set up: is gcloud here, is someone signed in (through here), and
// what Pi was given.
function status({ env = null } = {}) {
  env = env || process.env;
  const settings = readJson(path.join(dirOf(env), 'settings.json')) || {};
  const login = readJson(loginFile(env));
  return {
    gcloud: !!gcloudBin(env), signedIn: !!(login && login.refresh_token), credentials: fs.existsSync(credentialsFile(env)) ? credentialsFile(env) : null,
    project: settings.project || '', location: settings.location || '', serviceAccount: settings.serviceAccount || '', file: settings.file || '',
    // Google's priority lane for Gemini 4 (off unless turned on).
    priority: settings.priority === true,
  };
}
// Google's own sign-in, in its own words (a link to open, then the code
// the page gives, typed back). Read and answered like any sign-in here
// (guest.read / guest.write).
function loginStart({ env = null } = {}) {
  env = env || process.env;
  const bin = gcloudBin(env);
  if (!bin) throw Object.assign(new Error('Signing in to Google Cloud from here needs Google\u2019s gcloud program on this computer (the Google Cloud CLI). Without it, sign in on any computer that has it and give the file it leaves (application_default_credentials.json) below.'), { status: 409 });
  const config = path.join(dirOf(env), 'gcloud');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  const child = spawn(bin, ['auth', 'application-default', 'login', '--no-launch-browser'], {
    cwd: os.homedir(), env: { ...env, CLOUDSDK_CONFIG: config, CLOUDSDK_CORE_DISABLE_USAGE_REPORTING: '1', NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
  return { id: host.track(child, { mergeStderr: true, login: 'gcloud' }) };
}
// The file Pi reads, from the sign-in (or from a file the person names:
// any file Google's libraries take as application default credentials).
function connect({ project, location = 'global', serviceAccount = '', file = '', priority = null, env = null } = {}) {
  env = env || process.env;
  project = String(project || '').trim(); location = String(location || '').trim() || 'global'; serviceAccount = String(serviceAccount || '').trim(); file = String(file || '').trim();
  if (!PROJECT.test(project)) throw Object.assign(new Error('The project is its ID, like quiver-514518 (lowercase letters, digits and dashes).'), { status: 400 });
  if (!LOCATION.test(location)) throw Object.assign(new Error('The place is a Google Cloud location, like global or us-central1.'), { status: 400 });
  if (serviceAccount && !SERVICE_ACCOUNT.test(serviceAccount)) throw Object.assign(new Error('A service account looks like name@project.iam.gserviceaccount.com.'), { status: 400 });
  if (file && !path.isAbsolute(file)) throw Object.assign(new Error('Give the whole path of the credentials file.'), { status: 400 });
  const source = readJson(file || loginFile(env));
  if (!source || typeof source.type !== 'string') throw Object.assign(new Error(file ? 'That file is not a Google credentials file: ' + file : 'Nobody is signed in to Google Cloud here yet. Sign in first.'), { status: 409 });
  if (source.type === 'service_account') throw Object.assign(new Error('That file is a service-account key: a long-lived secret, the thing a no-key setup avoids. Sign in instead.'), { status: 400 });
  // The project that pays for the calls (a person's sign-in names none).
  const signIn = source.type === 'authorized_user' ? { ...source, quota_project_id: project } : source;
  const credentials = serviceAccount
    ? { type: 'impersonated_service_account', service_account_impersonation_url: 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/' + serviceAccount + ':generateAccessToken', delegates: [], source_credentials: source, quota_project_id: project }
    : signIn;
  writePrivate(credentialsFile(env), credentials);
  const before = readJson(path.join(dirOf(env), 'settings.json')) || {};
  const lane = typeof priority === 'boolean' ? priority : before.priority === true;
  writePrivate(path.join(dirOf(env), 'settings.json'), { project, location, serviceAccount, file, priority: lane });
  return { credentials: credentialsFile(env), project, location, serviceAccount, priority: lane };
}
// The lane alone, the connection unchanged.
function setLane({ priority, env = null } = {}) {
  env = env || process.env;
  const file = path.join(dirOf(env), 'settings.json');
  const settings = readJson(file);
  if (!settings || !settings.project) throw Object.assign(new Error('Google Cloud is not connected here.'), { status: 409 });
  writePrivate(file, { ...settings, priority: priority === true });
  return { priority: priority === true };
}
function disconnect({ env = null } = {}) {
  env = env || process.env;
  fs.rmSync(dirOf(env), { recursive: true, force: true });
  return true;
}

module.exports = { status, loginStart, connect, setLane, disconnect, dirOf };
