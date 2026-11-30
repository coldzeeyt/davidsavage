// Twig: a shared stick-figure pet. Anyone picks a name and asks him to do something;
// Claude decides how he acts it out, invents new moves/props when needed, and he
// remembers things people teach him. Live updates go out over Server-Sent Events.
const express = require('express');
const crypto = require('crypto');

const KEY = process.env.ANTHROPIC_API_KEY || '';
const QUICK = process.env.TWIG_MODEL_QUICK || 'claude-haiku-5-5';
const SMART = process.env.TWIG_MODEL_SMART || 'claude-sonnet-5-5';
const DAILY = Number(process.env.TWIG_DAILY_LIMIT || 1500);        // all requests per day
const DAILY_NEW = Number(process.env.TWIG_DAILY_NEW_LIMIT || 80);  // invented moves/props per day

const ACTIONS = ['eat', 'drink', 'sleep', 'dance', 'jump', 'wave', 'sit', 'play_ball', 'read', 'exercise', 'cry', 'laugh', 'backflip', 'spin', 'walk', 'sing', 'guitar', 'think', 'celebrate', 'hold', 'refuse', 'love', 'fall', 'meditate'];
const PROPS = ['bagel', 'apple', 'pizza', 'burger', 'donut', 'cookie', 'icecream', 'banana', 'coffee', 'soda', 'water', 'ball', 'book', 'guitar', 'dumbbell', 'flower', 'balloon', 'mic', 'phone', 'hat'];
const LEVELS = [0, 3, 7, 14, 25]; // uses needed for level 1..5

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40);
const num = (v, lo, hi, d) => { v = +v; return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d; };
const levelOf = (n) => { let l = 1; for (let i = 0; i < LEVELS.length; i++) if (n >= LEVELS[i]) l = i + 1; return l; };

function parseJSON(text) {
  const s = String(text || ''); const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no json');
  return JSON.parse(s.slice(a, b + 1));
}
const WS = process.env.ANTHROPIC_WORKSPACE_ID || '';
let authMode = 'bearer'; // newer keys use Authorization: Bearer; older ones x-api-key
const authHeaders = (mode) => ({ ...(mode === 'bearer' ? { authorization: 'Bearer ' + KEY } : { 'x-api-key': KEY }), ...(WS ? { 'anthropic-workspace-id': WS } : {}) });
async function call(path, init) {
  const go = (mode) => fetch('https://api.anthropic.com' + path, { ...init, signal: AbortSignal.timeout(90000), headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...authHeaders(mode) } });
  let r = await go(authMode);
  if (r.status === 401) { const other = authMode === 'bearer' ? 'xkey' : 'bearer'; const r2 = await go(other); if (r2.status !== 401) { authMode = other; r = r2; } }
  return r;
}
async function claude(model, prompt, maxTokens) {
  if (!KEY) { const e = new Error('ANTHROPIC_API_KEY is not set'); e.code = 'nokey'; throw e; }
  const r = await call('/v1/messages', { method: 'POST', body: JSON.stringify({ model, max_tokens: maxTokens, messages: [{ role: 'user', content: prompt }] }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j?.error?.message || 'AI request failed (' + r.status + ')'); e.code = r.status === 429 ? 'rate' : 'ai'; throw e; }
  return parseJSON((j.content || []).map((c) => c.text || '').join(''));
}
// Startup check so the Railway logs say whether the key works (listing models costs nothing).
if (KEY) setTimeout(async () => {
  try { const r = await call('/v1/models?limit=1', { method: 'GET' }); const j = await r.json().catch(() => ({}));
    console.log(r.ok ? `[twig] API key works (${authMode})` : `[twig] API key problem: ${r.status} ${j?.error?.message || ''}`); }
  catch (e) { console.warn('[twig] API key check failed', e.message); }
}, 1500);

// Light checks only: the page sanitizes SVG and keyframes again before drawing them.
const svgOk = (s) => typeof s === 'string' && s.length > 10 && s.length < 9000 && !/<\s*(script|foreignObject|image|use|style|a)\b|on\w+\s*=|javascript:|url\(/i.test(s);
function framesOk(arr) {
  if (!Array.isArray(arr)) return null;
  const out = arr.filter((f) => f && typeof f === 'object').slice(0, 48).map((f) => {
    const o = {}; for (const [k, v] of Object.entries(f)) {
      if (typeof v === 'number' || typeof v === 'boolean' || v === null) o[k] = v;
      else if (typeof v === 'string') o[k] = v.slice(0, 60);
      else if (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number')) o[k] = v;
    } return o;
  });
  return out.length >= 3 ? out : null;
}

const RIG = `Twig is a front-facing stick figure. Keyframe coordinates are pixels relative to his hip; y grows downward. Standing pose:
{"y":66,"tilt":0,"lh":[-16,0],"rh":[16,0],"lf":[-12,66],"rf":[12,66]}
- x: position on a 400px stage, 200 is centre (60..340). y: hip height above the floor (66 standing, 42 crouched, 16 sitting on the floor, 100-140 mid-jump). Feet touch the floor when the foot's y equals y.
- tilt: whole-body rotation in degrees around the hip (positive tips right, -90 lies down with head to the left, -360 = full flip; end within ±360).
- lh, rh: left/right hand targets [x,y] from the hip. Shoulders at [0,-43], arm reach 53. Head centre [0,-64], mouth [0,-58].
- lf, rf: foot targets from the hip, leg reach 68.
- ft: 0 = feet keep floor orientation, 1 = feet rotate with the body (use 1 when lying down or flipping, back to 0 when standing).
- sx: horizontal scale; tween 1 -> -1 -> 1 to turn around. hd: head tilt degrees. lk: eye direction -1..1.
- face: smile|grin|open|chew|sad|flat|wow|laugh|sleep|cry|calm
- prop / prop2: prop id in slot 1 / slot 2 (null hides). pa / pa2: anchor rh|lh|head|hip|floor. px,py,pr,ps (slot 1) and qx,qy,qr,qs (slot 2): offset x, offset y, rotation, scale from the anchor. With anchor floor, px is from Twig's x and py from the floor line (negative = up).
- bite: 0-3 bite marks taken out of the slot 1 prop. fx: crumbs|hearts|notes|zzz|tears|sweat|sparkle|confetti|stars|dots (a burst from his head). say: speech bubble text ("" clears).
- ease: io (default) | in | out | lin. d: milliseconds to move from the previous keyframe to this one.
Each keyframe lists only what changes; everything else holds.
Make it feel alive and natural: anticipation before big moves (crouch before a jump), 200-700ms per keyframe, small holds, follow-through, a little head motion, weight shifts. 6-14 seconds, 12-40 keyframes, end close to the standing pose at x 200.
Example (eating a bagel): [{"d":380,"rh":[24,-24],"hd":6,"lk":0.7,"face":"wow","prop":"bagel","pa":"rh","py":-6},{"d":420,"rh":[3,-55],"face":"open","px":6,"py":-4},{"d":200,"face":"chew","bite":1,"fx":"crumbs"},{"d":420,"rh":[18,-30]},{"d":360,"rh":[3,-55],"face":"open"},{"d":200,"face":"chew","bite":3,"fx":"crumbs","prop":null},{"d":500,"rh":[16,0],"face":"smile","fx":"hearts"}]`;
const DRAW = `Props are SVG fragments using only g, path, circle, ellipse, rect, line, polyline, polygon with hex fill/stroke colours (no text, gradients, filters, images or url()). The origin 0,0 is where he holds it (or its centre/base for things that aren't held). A hand-held item is about 30px across; something big like a vehicle can be up to 90px. Use a darker outline stroke (1.2-1.6) and simple flat colours so it reads clearly.`;

module.exports = function twig(store) {
  const r = express.Router();
  r.use(express.json({ limit: '20kb' }));

  // ---------- state ----------
  let S = null; // { items, moves, props, memories, personality, skills, day:{d,n,nnew} }
  const fresh = () => ({ items: [], moves: {}, props: {}, memories: [], personality: '', skills: {}, day: { d: '', n: 0, nnew: 0 }, since: Date.now() });
  async function load() { if (!S) S = await store.get('twig:state', fresh()); for (const [k, v] of Object.entries(fresh())) if (S[k] === undefined) S[k] = v; return S; }
  let saveT = null;
  const save = () => { clearTimeout(saveT); saveT = setTimeout(() => store.set('twig:state', S).catch((e) => console.warn('[twig] save failed', e.message)), 300); };

  // ---------- live stream ----------
  const clients = new Set();
  const send = (type, data) => { const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`; for (const c of clients) c.write(msg); };
  setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000).unref();

  const pub = (it) => ({ id: it.id, t: it.t, name: it.name, text: it.text, ok: it.ok, status: it.status, action: it.action, prop: it.prop, move: it.move, say: it.say, label: it.label, d: it.d, skill: it.skill, level: it.level, levelUp: it.levelUp, memory: it.memory });
  function upsert(it) {
    const i = S.items.findIndex((x) => x.id === it.id);
    if (i >= 0) S.items[i] = it; else S.items.push(it);
    if (S.items.length > 300) S.items.splice(0, S.items.length - 300);
    save(); send('item', pub(it));
  }

  // ---------- rate limits ----------
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 36e5)) hits.delete(k); }, 6e5).unref();
  function gate(ip) {
    const now = Date.now(); const arr = (hits.get(ip) || []).filter((t) => now - t < 36e5);
    if (arr.length && now - arr[arr.length - 1] < 10000) return `Give Twig ${Math.ceil((10000 - (now - arr[arr.length - 1])) / 1000)} seconds to catch his breath.`;
    if (arr.length >= 30) return 'Twig needs a break from you. Try again in a bit.';
    const today = new Date().toISOString().slice(0, 10);
    if (S.day.d !== today) S.day = { d: today, n: 0, nnew: 0 };
    if (S.day.n >= DAILY) return 'Twig is worn out for today. Come back tomorrow.';
    arr.push(now); hits.set(ip, arr); S.day.n++; return null;
  }

  // ---------- prompts ----------
  const learned = () => Object.entries(S.moves).slice(-60).map(([k, v]) => `${k}: ${v.desc}`).join('\n') || '(none yet)';
  const allProps = () => PROPS.concat(Object.keys(S.props));
  const mems = () => S.memories.slice(-40).map((m) => '- ' + m.text).join('\n') || '(nothing yet)';
  function stats() {
    const s = { f: 70, e: 70, u: 70 }, R = { f: 1 / 6, e: 1 / 9, u: 1 / 5 };
    const list = S.items.filter((i) => i.status !== 'learning'); let last = list.length ? list[0].t : Date.now();
    const decay = (t) => { const m = Math.max(0, (t - last) / 6e4); for (const k in s) s[k] = Math.max(0, s[k] - m * R[k]); last = t; };
    for (const it of list) { decay(it.t); const d = it.d || {}; for (const k of ['f', 'e', 'u']) s[k] = Math.min(100, Math.max(0, s[k] + (+d[k] || 0))); }
    decay(Date.now()); return s;
  }
  function prompt1(name, text) {
    const st = stats();
    return `You are the brain of Twig, a stick-figure virtual pet on a public website. A visitor typed a request for him. Decide how Twig acts it out.

Visitor's name: ${JSON.stringify(name)}
Request: ${JSON.stringify(text)}
Twig's stats (0-100): fullness ${Math.round(st.f)}, energy ${Math.round(st.e)}, fun ${Math.round(st.u)}.
Twig's personality so far: ${S.personality || 'curious, cheerful, a little goofy'}
Things Twig remembers:
${mems()}

Built-in actions: ${ACTIONS.join(', ')}
(eat and drink take a food/drink prop; hold shows a prop off (hat = he wears it); exercise takes optional "dumbbell"; play_ball, read, sing, guitar bring their own props.)
Props available: ${allProps().join(', ')}
Learned moves Twig invented earlier (id: description):
${learned()}

Return only JSON:
{"ok":true,"nameOk":true,"kind":"builtin"|"learned"|"new","action":"<built-in action or null>","prop":"<prop id or a NEW snake_case prop name, or null>","move":"<learned move id or null>","idea":"<for kind new: one or two sentences describing exactly how Twig should move>","say":"<what Twig says in a speech bubble, under 45 chars, casual and cute, no emoji>","label":"<past tense summary for the activity list, under 40 chars, e.g. ate a bagel>","remember":"<a short lasting fact Twig should remember from this, or null>","f":<fullness change -40..50>,"e":<energy change -40..60>,"u":<fun change -30..40>}

Rules:
- ok=false, action "refuse", for anything hateful, sexual, harassing, about self-harm, violent toward real people, spam, or containing personal info (addresses, phone numbers). label "turned down a request".
- nameOk=false if the visitor's name is offensive.
- Use kind "builtin" when a built-in action fits well. If it needs an object Twig doesn't have (eat sushi, hold a sword), keep the action and put the new prop name in "prop"; it will be drawn.
- Use kind "learned" if a learned move matches.
- Use kind "new" only when nothing existing fits (ride a unicycle, do the worm, juggle, moonwalk). Put the plan in "idea".
- "remember": only when the visitor teaches Twig something lasting and harmless, like a preference ("your favourite food is pizza"), a nickname, a friend's name the visitor gives as their own ("I'm your best friend"), a running joke, or a skill he just learned ("learned to moonwalk"). Write it from Twig's point of view in under 70 chars, e.g. "favourite food is pizza", "${name} is his best friend". Never store private info. Use memories to make Twig's reactions consistent (if he loves pizza and eats pizza, extra happy).
- Stats: eating raises fullness, sleep raises energy a lot, playing raises fun, exercise costs energy and fullness. If energy is under 15, Twig can be grumpy about energetic requests but still try.`;
  }
  const prompt2 = (text, plan) => `You animate Twig for a request nobody has asked for before.
Request: ${JSON.stringify(text)}
Plan: ${JSON.stringify(plan.idea || text)}

${RIG}

Existing props you can use by id: ${allProps().join(', ')}
${DRAW}

Return only JSON: {"id":"<short snake_case name for this move>","desc":"<one line description>","props":[{"id":"<snake_case>","svg":"<svg fragment>","edible":false}],"frames":[...keyframes...]}
Only include new props in "props". Every prop id used in frames must exist or be in "props".`;
  const promptProp = (name, text) => `Draw a prop called ${JSON.stringify(name)} for Twig, a stick figure pet (request: ${JSON.stringify(text)}).
${DRAW}
Return only JSON: {"svg":"<svg fragment>","edible":true|false}`;
  const promptPersona = () => `Twig is a stick-figure pet that everyone on a website looks after together. From what he remembers and what people have asked him lately, write his personality in two short sentences, third person, warm and a bit funny. No emoji.
Memories:
${mems()}
Recent things he did: ${S.items.slice(-25).filter((i) => i.ok !== false && i.label).map((i) => i.label).join('; ')}
Return only JSON: {"personality":"..."}`;

  // ---------- skills + memory ----------
  function useSkill(it) {
    const key = it.move || it.action; if (!key || it.ok === false || it.status === 'failed') return;
    const before = S.skills[key] || 0; S.skills[key] = before + 1;
    const lv = levelOf(S.skills[key]); it.skill = key; it.level = lv;
    if (lv > levelOf(before)) it.levelUp = lv;
    send('skills', S.skills);
  }
  function remember(text, name) {
    text = clean(text, 80); if (!text) return null;
    if (S.memories.some((m) => m.text.toLowerCase() === text.toLowerCase())) return null;
    S.memories.push({ id: crypto.randomBytes(4).toString('hex'), text, by: name, t: Date.now() });
    if (S.memories.length > 80) S.memories.splice(0, S.memories.length - 80);
    send('memories', S.memories.slice(-80));
    return text;
  }
  let personaBusy = false, sincePersona = 0;
  async function refreshPersona() {
    if (personaBusy) return; personaBusy = true;
    try { const j = await claude(QUICK, promptPersona(), 300); if (j && typeof j.personality === 'string') { S.personality = clean(j.personality, 260); save(); send('personality', S.personality); } }
    catch (e) { console.warn('[twig] persona', e.message); } finally { personaBusy = false; }
  }

  // ---------- the work ----------
  async function handle(it, text) {
    let plan;
    try { plan = await claude(QUICK, prompt1(it.name, text), 700); }
    catch (e) { it.status = 'failed'; it.say = ''; upsert(it); console.warn('[twig] plan', e.message); return; }
    if (plan.nameOk === false) it.name = 'Someone';
    const d = { f: num(plan.f, -40, 50, 0), e: num(plan.e, -40, 60, 0), u: num(plan.u, -30, 40, 0) };
    const say = clean(plan.say, 60), label = clean(plan.label, 50);
    if (plan.ok === false) { Object.assign(it, { text: '', ok: false, status: 'done', action: 'refuse', say: say || 'nope, not doing that', label: 'turned down a request', d: {} }); upsert(it); return; }
    let kind = plan.kind, action = ACTIONS.includes(plan.action) ? plan.action : null, prop = plan.prop ? slug(plan.prop) : null, move = plan.move && S.moves[plan.move] ? plan.move : null;
    if (kind === 'learned' && !move) kind = action ? 'builtin' : 'new';
    if (kind === 'builtin' && !action) kind = 'new';
    if (kind !== 'builtin') prop = null;
    const needProp = kind === 'builtin' && prop && !PROPS.includes(prop) && !S.props[prop];
    Object.assign(it, { ok: true, say, label, d });
    if ((kind === 'new' || needProp) && S.day.nnew >= DAILY_NEW) {
      // out of invention budget today: fall back to something he already knows
      kind = 'builtin'; action = action || 'think'; if (needProp) prop = null;
    }
    if (kind === 'new' || (kind === 'builtin' && needProp)) {
      S.day.nnew++; it.status = 'learning'; upsert(it);
      try {
        if (kind === 'new') {
          const mv = await claude(SMART, prompt2(text, plan), 8000);
          const frames = framesOk(mv && mv.frames); if (!frames) throw new Error('no frames');
          let mid = slug(mv.id || text) || 'move_' + it.id; if (S.moves[mid]) mid = mid + '_' + it.id.slice(0, 4);
          for (const p of (Array.isArray(mv.props) ? mv.props.slice(0, 4) : [])) {
            const pid = slug(p && p.id); if (!pid || PROPS.includes(pid) || !svgOk(p.svg)) continue;
            S.props[pid] = { svg: p.svg, edible: !!p.edible, t: Date.now() }; send('prop', { id: pid, ...S.props[pid] });
          }
          S.moves[mid] = { desc: clean(mv.desc || plan.idea || text, 120), frames, by: it.name, t: Date.now() };
          send('move', { id: mid, ...S.moves[mid] });
          Object.assign(it, { status: 'done', move: mid, action: null, prop: null });
          if (!plan.remember) plan.remember = 'learned to ' + clean(text, 50).toLowerCase().replace(/^(can you|please|go|now)\s+/g, '');
        } else {
          const pr = await claude(SMART, promptProp(prop, text), 3000);
          if (!svgOk(pr && pr.svg)) throw new Error('bad svg');
          S.props[prop] = { svg: pr.svg, edible: !!pr.edible, t: Date.now() }; send('prop', { id: prop, ...S.props[prop] });
          Object.assign(it, { status: 'done', action, prop });
        }
      } catch (e) { console.warn('[twig] learn', e.message); it.status = 'failed'; upsert(it); return; }
    } else {
      Object.assign(it, { status: 'done', action: kind === 'learned' ? null : action, move: kind === 'learned' ? move : null, prop: kind === 'builtin' ? prop : null });
    }
    if (plan.remember) it.memory = remember(plan.remember, it.name);
    useSkill(it); upsert(it);
    if (++sincePersona >= 8 || (it.memory && !S.personality)) { sincePersona = 0; refreshPersona(); }
  }

  // ---------- routes ----------
  r.get('/state', async (req, res) => {
    await load();
    res.set('Cache-Control', 'no-store');
    res.json({ items: S.items.slice(-80).map(pub), moves: S.moves, props: S.props, memories: S.memories.slice(-80), personality: S.personality, skills: S.skills, levels: LEVELS, ready: !!KEY });
  });
  r.get('/stream', async (req, res) => {
    await load();
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); res.write('retry: 3000\n\n');
    clients.add(res); send('online', clients.size);
    req.on('close', () => { clients.delete(res); send('online', clients.size); });
  });
  r.post('/ask', async (req, res) => {
    await load();
    const name = clean(req.body && req.body.name, 24) || 'Someone';
    const text = clean(req.body && req.body.text, 140);
    if (!text) return res.status(400).json({ error: 'Type something for Twig to do.' });
    if (!KEY) return res.status(503).json({ error: 'Twig is still waking up. Try again soon.' });
    const ip = req.ip || 'x'; const no = gate(ip);
    if (no) return res.status(429).json({ error: no });
    const it = { id: Date.now().toString(36) + crypto.randomBytes(3).toString('hex'), t: Date.now(), name, text, ok: true, status: 'thinking' };
    upsert(it);
    res.json({ id: it.id });
    handle(it, text).catch((e) => { console.warn('[twig] handle', e); it.status = 'failed'; upsert(it); });
  });
  return r;
};
