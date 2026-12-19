#!/usr/bin/env node
// VDS MCP server: lets an assistant (e.g. a Claude session) read and edit the household's shopping
// lists through an access key, without a password. Dependency-free: MCP over stdio is
// newline-delimited JSON-RPC 2.0, and this file speaks exactly the part of it that tools need.
//
// Setup:
//   1. In VDS: Profil → Zugangsschlüssel → Erstellen. Copy the key (shown once).
//   2. Register the server with your MCP client, e.g. in ~/.claude.json (user scope):
//        "mcpServers": { "vds": { "type": "stdio", "command": "node",
//          "args": ["/path/to/vorratsdatenspeicher/mcp/vds-mcp.mjs"],
//          "env": { "VDS_URL": "https://vds.example.org", "VDS_TOKEN": "vds_…" } } }
//
// The key can only reach the shopping-list routes (backend/src/auth/apiToken.ts); revoke it in the
// profile and this server stops working at once.

const VERSION = '1.0.0';
const BASE = (process.env.VDS_URL ?? '').replace(/\/+$/, '');
const TOKEN = process.env.VDS_TOKEN ?? '';

// ── VDS API ─────────────────────────────────────────────────────────────────
async function vds(method, path, body) {
  if (!BASE || !TOKEN) throw new Error('VDS_URL und VDS_TOKEN müssen gesetzt sein (siehe Kopf von vds-mcp.mjs).');
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    if (res.status === 401) throw new Error('VDS lehnt den Zugangsschlüssel ab (widerrufen oder falsch).');
    throw new Error(`VDS ${res.status}: ${(data && (data.message || data.error)) || text}`);
  }
  return data;
}

async function lists() {
  return vds('GET', '/api/shopping-lists');
}

/** A list by id or name (exact, then prefix, case-insensitive); the first list when omitted. */
async function resolveList(ref) {
  const all = await lists();
  if (!all.length) throw new Error('Es gibt keine Einkaufsliste.');
  if (ref === undefined || ref === null || String(ref).trim() === '') return all[0];
  const s = String(ref).trim().toLowerCase();
  const hit = all.find(l => String(l.id) === s)
    ?? all.find(l => l.name.toLowerCase() === s)
    ?? all.find(l => l.name.toLowerCase().startsWith(s));
  if (!hit) throw new Error(`Liste „${ref}“ gibt es nicht. Vorhanden: ${all.map(l => `${l.name} (${l.id})`).join(', ')}`);
  return hit;
}

const itemView = i => ({
  id: i.id, titel: i.title, menge: i.menge, einheit: i.einheit, kommentar: i.comment,
  erledigt: i.done, von: i.added_by, seit: i.added_at,
});

// ── Tools ───────────────────────────────────────────────────────────────────
const LIST_ARG = { type: 'string', description: 'Liste als Name oder id, z. B. "Baumarkt". Ohne Angabe: die erste Liste.' };

const TOOLS = [
  {
    name: 'listen',
    description: 'Zeigt alle Einkaufslisten mit id, Name, Art und Anzahl der Einträge.',
    inputSchema: { type: 'object', properties: {} },
    run: async () => (await lists()).map(l => ({ id: l.id, name: l.name, art: l.store_type, eintraege: l.item_count })),
  },
  {
    name: 'eintraege',
    description: 'Liest die Einträge einer Einkaufsliste.',
    inputSchema: {
      type: 'object',
      properties: {
        liste: LIST_ARG,
        auch_erledigte: { type: 'boolean', description: 'Auch abgehakte Einträge zeigen (Standard: nein).' },
      },
    },
    run: async a => {
      const l = await resolveList(a.liste);
      const items = await vds('GET', `/api/shopping-list?list_id=${l.id}`);
      return { liste: l.name, eintraege: items.filter(i => a.auch_erledigte || !i.done).map(itemView) };
    },
  },
  {
    name: 'hinzufuegen',
    description: 'Setzt einen Eintrag auf eine Einkaufsliste. Steht ein offener Eintrag mit gleichem Titel schon drauf, wird nichts doppelt eingetragen (außer mit trotzdem=true).',
    inputSchema: {
      type: 'object',
      required: ['titel'],
      properties: {
        titel: { type: 'string', description: 'Was gekauft werden soll, z. B. "Blechschrauben 2,2 × 9,5 mm".' },
        menge: { type: 'number', description: 'Menge, Standard 1.' },
        einheit: { type: 'string', description: 'Einheit, z. B. "Stück", "Packung", "kg".' },
        kommentar: { type: 'string', description: 'Wofür oder worauf zu achten ist.' },
        liste: LIST_ARG,
        von: { type: 'string', description: 'Wer einträgt, z. B. der Name der Claude-Sitzung. Erscheint als „hinzugefügt von“.' },
        trotzdem: { type: 'boolean', description: 'Auch eintragen, wenn der gleiche Titel schon offen auf der Liste steht.' },
      },
    },
    run: async a => {
      const titel = String(a.titel ?? '').trim();
      if (!titel) throw new Error('titel fehlt');
      const l = await resolveList(a.liste);
      if (!a.trotzdem) {
        const items = await vds('GET', `/api/shopping-list?list_id=${l.id}`);
        const same = items.find(i => !i.done && String(i.title).trim().toLowerCase() === titel.toLowerCase());
        if (same) return { schon_drauf: true, liste: l.name, eintrag: itemView(same) };
      }
      const res = await vds('POST', '/api/shopping-list', {
        title: titel,
        menge: a.menge ?? null,
        einheit: a.einheit ?? null,
        comment: a.kommentar ?? null,
        list_id: l.id,
        added_by: a.von ?? undefined,
      });
      return { eingetragen: true, id: res.id, liste: l.name };
    },
  },
  {
    name: 'aendern',
    description: 'Ändert einen Eintrag (per id aus eintraege) oder hakt ihn ab. Nur angegebene Felder ändern sich.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer', description: 'id des Eintrags.' },
        erledigt: { type: 'boolean', description: 'true = abhaken, false = wieder offen.' },
        titel: { type: 'string' },
        menge: { type: 'number' },
        einheit: { type: 'string' },
        kommentar: { type: 'string', description: 'Leerer Text löscht den Kommentar.' },
      },
    },
    run: async a => {
      const body = {};
      if (a.erledigt !== undefined) body.done = !!a.erledigt;
      if (a.titel !== undefined) body.title = String(a.titel);
      if (a.menge !== undefined) body.menge = a.menge;
      if (a.einheit !== undefined) body.einheit = String(a.einheit);
      if (a.kommentar !== undefined) body.comment = String(a.kommentar);
      if (!Object.keys(body).length) throw new Error('Nichts zu ändern angegeben.');
      await vds('PATCH', `/api/shopping-list/${Number(a.id)}`, body);
      return { geaendert: true, id: Number(a.id) };
    },
  },
];

// ── MCP over stdio ──────────────────────────────────────────────────────────
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'vds', version: VERSION },
        instructions: 'Einkaufslisten des Haushalts in VDS (Vorratsdatenspeicher). Bei hinzufuegen immer "von" mit dem Namen der eigenen Sitzung angeben.',
      });
    case 'ping':
      return isRequest && reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS.map(({ run, ...t }) => t) });
    case 'tools/call': {
      const tool = TOOLS.find(t => t.name === params?.name);
      if (!tool) return fail(id, -32602, `Unbekanntes Werkzeug: ${params?.name}`);
      try {
        const out = await tool.run(params?.arguments ?? {});
        return reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: String(e?.message ?? e) }], isError: true });
      }
    }
    default:
      // Notifications (no id) such as notifications/initialized need no answer.
      if (isRequest) fail(id, -32601, `Method not found: ${method}`);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { fail(null, -32700, 'Parse error'); continue; }
    handle(msg).catch(e => process.stderr.write(`[vds-mcp] ${e?.stack ?? e}\n`));
  }
});
process.stdin.on('end', () => process.exit(0));
