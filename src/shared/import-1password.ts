// 1Password's .1pux export: a ZIP whose export.data is JSON (accounts → vaults → items). The layout is 1Password's
// published 1PUX format; nothing here is copied code. Logins and passwords become logins, credit cards cards,
// identities identities, SSH keys SSH keys; every other category (documents, licences, routers, ...) becomes a secure note whose
// fields are custom fields. Concealed values stay hidden fields. Trashed items are left out. With more than one
// vault, each vault becomes a folder.
import type { Imported } from "./import-csv.ts";
import { asObject } from "./validate.ts";
import { readZipEntry } from "./zip.ts";

type Json = Record<string, unknown>;
const o = (v: unknown): Json => asObject(v) ?? {};
const a = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const s = (v: unknown): string => {
  if (typeof v === "string") return v;
  return typeof v === "number" ? String(v) : "";
};

const MAX_DATA = 64 * 1024 * 1024;

export async function onePuxToExport(zip: Uint8Array): Promise<Imported> {
  const data = await readZipEntry(zip, (n) => n === "export.data" || n.endsWith("/export.data"), MAX_DATA);
  if (!data) throw new Error("This is not a 1Password .1pux export");
  const parsed: unknown = JSON.parse(new TextDecoder().decode(data));
  return onePuxDataToExport(parsed);
}

/** One field's value as text, and whether 1Password conceals it. */
function valueOf(v: unknown): { text: string; concealed: boolean; kind: string } {
  const [kind, raw] = Object.entries(o(v))[0] ?? ["", ""];
  if (kind === "email") return { text: typeof raw === "string" ? raw : s(o(raw).email_address), concealed: false, kind };
  if (kind === "address") {
    const ad = o(raw);
    return { text: [ad.street, ad.city, ad.state, ad.zip, ad.country].map(s).filter(Boolean).join(", "), concealed: false, kind };
  }
  // An SSH key's value is an object: its private key is the secret, the rest is read where the key item is built.
  if (kind === "sshKey") return { text: s(o(raw).privateKey), concealed: true, kind };
  if (kind === "date" && typeof raw === "number") return { text: new Date(raw * 1000).toISOString().slice(0, 10), concealed: false, kind };
  return { text: s(raw), concealed: kind === "concealed" || kind === "totp", kind };
}

interface Field {
  id: string;
  title: string;
  text: string;
  concealed: boolean;
  kind: string;
  raw: unknown;
}

interface FieldBag {
  fields: Field[];
  taken: Set<Field>;
  take: (pred: (f: Field) => boolean) => string;
  byId: (...ids: string[]) => string;
}

const hasAttachments = (details: Json): boolean =>
  Object.keys(o(details.documentAttributes)).length > 0 || a(details.sections).some((sec) => a(o(sec).fields).some((f) => "file" in o(o(f).value)));

export function onePuxDataToExport(doc: unknown): Imported {
  const vaults = a(o(doc).accounts).flatMap((acc) => a(o(acc).vaults));
  if (!vaults.length) throw new Error("This is not a 1Password .1pux export");
  const folders = vaults.length > 1 ? vaults.map((v, i) => ({ id: String(i), name: s(o(o(v).attrs).name) || "--" })) : [];
  const items: Json[] = [];
  const attachmentsLeft: string[] = [];
  vaults.forEach((vault, vi) => {
    for (const raw of a(o(vault).items)) {
      const it = o(raw);
      if (it.trashed === true || it.state === "trashed") continue;
      const made = item(it, folders.length ? String(vi) : null);
      items.push(made);
      // A document, or a file field: the files are not imported, and the user is told which items had them.
      if (hasAttachments(o(it.details))) attachmentsLeft.push(s(made.name));
    }
  });
  return { folders, items, attachmentsLeft };
}

const opt = (v: string): string | null => v || null;

function buildLogin(details: Json, overview: Json, bag: FieldBag): { body: Json; extra: Json[] } {
  const loginFields = a(details.loginFields).map(o);
  const user = loginFields.find((f) => f.designation === "username");
  const pass = loginFields.find((f) => f.designation === "password");
  const extra = loginFields
    .filter((f) => f !== user && f !== pass && s(f.value) && f.fieldType !== "B" && f.fieldType !== "I")
    .map((f): Json => ({ name: s(f.name) || s(f.designation) || s(f.id), value: s(f.value), type: f.fieldType === "P" ? 1 : 0 }));
  const urls = a(overview.urls).map((u) => s(o(u).url)).filter(Boolean);
  if (!urls.length && s(overview.url)) urls.push(s(overview.url));
  const passwordHistory = a(details.passwordHistory)
    .map((p) => ({ password: s(o(p).value), lastUsedDate: new Date(Number(o(p).time) * 1000 || Date.now()).toISOString() }))
    .filter((p) => p.password)
    .slice(0, 5);
  return {
    body: {
      type: 1,
      login: { username: opt(s(user?.value)), password: opt(s(pass?.value) || s(details.password)), totp: opt(bag.take((f) => f.kind === "totp")), uris: urls.map((uri) => ({ uri, match: null })) },
      passwordHistory,
    },
    extra,
  };
}

function buildCard(bag: FieldBag): Json {
  const expiry = bag.byId("expiry");
  return {
    type: 3,
    card: {
      cardholderName: opt(bag.byId("cardholder")),
      brand: opt(bag.byId("type")),
      number: opt(bag.byId("ccnum")),
      code: opt(bag.byId("cvv")),
      expMonth: expiry.length === 6 ? String(Number(expiry.slice(4))) : null,
      expYear: expiry.length === 6 ? expiry.slice(0, 4) : null,
    },
  };
}

function buildIdentity(bag: FieldBag): Json {
  const address = bag.fields.find((f) => f.kind === "address" && !bag.taken.has(f));
  if (address) bag.taken.add(address);
  const ad = o(o(address?.raw).address);
  return {
    type: 4,
    identity: {
      firstName: opt(bag.byId("firstname")),
      middleName: opt(bag.byId("initial")),
      lastName: opt(bag.byId("lastname")),
      company: opt(bag.byId("company")),
      email: opt(bag.byId("email") || bag.take((f) => f.kind === "email")),
      phone: opt(bag.byId("defphone", "cellphone", "homephone", "busphone") || bag.take((f) => f.kind === "phone")),
      username: opt(bag.byId("username")),
      address1: opt(s(ad.street)),
      city: opt(s(ad.city)),
      state: opt(s(ad.state)),
      postalCode: opt(s(ad.zip)),
      country: opt(s(ad.country).toUpperCase()),
    },
  };
}

function buildSshKey(bag: FieldBag): Json | undefined {
  const sshKey = bag.fields.find((f) => f.kind === "sshKey" && f.text);
  if (!sshKey) return undefined;
  bag.taken.add(sshKey);
  const meta = o(o(o(sshKey.raw).sshKey).metadata);
  return { type: 5, sshKey: { privateKey: sshKey.text, publicKey: opt(s(meta.publicKey)), keyFingerprint: opt(s(meta.fingerprint)) } };
}

function buildTyped(category: string, details: Json, overview: Json, bag: FieldBag): { body: Json; extra: Json[] } {
  if (category === "001" || category === "005") return buildLogin(details, overview, bag);
  if (category === "002") return { body: buildCard(bag), extra: [] };
  if (category === "004") return { body: buildIdentity(bag), extra: [] };
  if (category === "114") {
    const ssh = buildSshKey(bag);
    if (ssh) return { body: ssh, extra: [] };
  }
  return { body: { type: 2, secureNote: { type: 0 } }, extra: [] };
}

function item(it: Json, folderId: string | null): Json {
  const details = o(it.details);
  const overview = o(it.overview);
  const fields: Field[] = a(details.sections).flatMap((sec) =>
    a(o(sec).fields).map((f) => ({ id: s(o(f).id), title: s(o(f).title), ...valueOf(o(f).value), raw: o(o(f).value) })),
  );
  const taken = new Set<Field>();
  const take = (pred: (f: Field) => boolean): string => {
    const f = fields.find((x) => !taken.has(x) && x.text && pred(x));
    if (f) taken.add(f);
    return f?.text ?? "";
  };
  const bag: FieldBag = { fields, taken, take, byId: (...ids) => take((f) => ids.includes(f.id)) };
  const { body, extra } = buildTyped(s(it.categoryUuid), details, overview, bag);
  const custom = fields.filter((f) => !taken.has(f) && f.text).map((f) => ({ name: f.title || f.id, value: f.text, type: f.concealed ? 1 : 0 }));
  return {
    name: s(overview.title) || "--",
    notes: s(details.notesPlain) || null,
    favorite: Number(it.favIndex) > 0,
    reprompt: 0,
    folderId,
    ...body,
    fields: [...extra, ...custom],
  };
}
