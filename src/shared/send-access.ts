import type { SendItem } from "./types.ts";
import { asString, ci } from "./validate.ts";

export type SendList = { items: SendItem[]; controls?: SendControls };
export type PreviousAccess = { previousEmails?: string; hadPassword?: boolean; removePassword?: boolean };

// Compare against the fresh GET before replacing a recipient list or removing protection.
export function sendAccessChanged(current: unknown, edit: Record<string, unknown>, previous: PreviousAccess): boolean {
  const emails = ci(current, "authType") === 0 ? asString(ci(current, "emails")) : undefined;
  if (edit.emails) return previous.previousEmails !== emails || previous.hadPassword !== Boolean(ci(current, "password"));
  return emails !== undefined && Boolean(previous.removePassword || edit.password);
}

export interface SendControls {
  access: number; // Policy values: 0 any, 1 password, 2 specific people (different from authType).
  domains: string[][];
  disabled: boolean;
  noHide: boolean;
}

const entries = (value: string) => value.split(",").map((s) => s.trim().toLowerCase());

export function sendControls(policies: unknown[], orgs: { id: string; type?: unknown }[]): SendControls {
  const exempt = new Set(orgs.filter((o) => o.type === 0 || o.type === 1).map((o) => o.id));
  const result: SendControls = { access: 0, domains: [], disabled: false, noHide: false };
  for (const p of policies) {
    if (ci(p, "enabled") !== true || exempt.has(asString(ci(p, "organizationId")))) continue;
    const type = ci(p, "type");
    const data = ci(p, "data");
    if (type === 6) result.disabled = true;
    if (type === 7 || type === 21) result.noHide ||= ci(data, "disableHideEmail") === true;
    if (type === 21) mergeControls(result, data);
  }
  return result;
}

function mergeControls(result: SendControls, data: unknown) {
  result.disabled ||= ci(data, "disableSend") === true;
  const access = ci(data, "whoCanAccess");
  if (access === 1 || access === 2) result.access = Math.max(result.access, access);
  const domains = ci(data, "allowedDomains");
  if (access === 2 && typeof domains === "string") result.domains.push(entries(domains).filter(Boolean).map(host));
}

function host(domain: string): string {
  if (!domain || /[\s%/:?#@\\]/u.test(domain)) return "";
  try {
    return new URL("https://" + domain).hostname.replace(/\.$/u, "");
  } catch {
    return "";
  }
}

export function recipients(value: string): string {
  return [...new Set(entries(value))].join(",");
}

export function validRecipients(value: string): boolean {
  return value.length <= 8192 && entries(value).every((email) => {
    if (!/^[^\s@,<>]+@[^\s@,<>]+$/u.test(email)) return false;
    const domain = host(email.slice(email.indexOf("@") + 1));
    return domain.includes(".") && domain.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(part));
  });
}

// Each organization must allow every recipient. A suffix must start on a label boundary.
export function allowedRecipients(value: string, lists: string[][]): boolean {
  return entries(value).every((email) => {
    const domain = host(email.slice(email.indexOf("@") + 1));
    return lists.every((list) => list.some((d) => d && (domain === d || domain.endsWith("." + d))));
  });
}
