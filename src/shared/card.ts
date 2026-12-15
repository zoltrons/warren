// Card number helpers: Luhn check, brand from the leading digits, and the grouping people read it in.

const digits = (n: string): string => n.replace(/[\s-]/g, "");

/** True when `n` is 12-19 digits with a valid Luhn checksum. */
export function luhnValid(n: string): boolean {
  const d = digits(n);
  if (!/^\d{12,19}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let v = Number(d[d.length - 1 - i]);
    if (i % 2 === 1 && (v *= 2) > 9) v -= 9;
    sum += v;
  }
  return sum % 10 === 0;
}

/** Brand names as the Bitwarden clients store them, or undefined when the prefix is not recognised. */
export function cardBrand(n: string): string | undefined {
  const d = digits(n);
  if (d.startsWith("4")) return "Visa";
  if (/^(5[1-5]|2(2[2-9]|[3-6]|7[01]|720))/.test(d)) return "Mastercard";
  if (/^3[47]/.test(d)) return "Amex";
  if (/^(5018|5020|5038|5893|6304|6759|676[1-3])/.test(d)) return "Maestro";
  if (/^(60(?!11)|652[12]|8[12]|508)/.test(d)) return "RuPay";
  // Troy: 979200-979289 is its own range; the rest are single Troy BINs inside 65 (Discover's) and 900, from
  // github.com/berkaybucan/turkey-bin-list (2026-01) plus 650173 (İş Bankası, Turkish BIN lists).
  // shortcut: no official Troy BIN list exists publicly; add a BIN when a Troy card shows as Discover, swap in an
  // official list if Troy publishes one.
  if (/^(9792[0-8]|650052|650173|654997|657366|657998|900002|900017|900020|900029|900210)/.test(d)) return "Troy";
  if (/^(6011|65|64[4-9])/.test(d)) return "Discover";
  if (/^3(0[0-5]|[68])/.test(d)) return "Diners Club";
  if (/^35(2[89]|[3-8])/.test(d)) return "JCB";
  if (d.startsWith("62")) return "UnionPay";
  return undefined;
}

/** The brand a card is shown with: the stored one, else (unset or "Other") the one its number implies. A Troy
 *  number wins over a stored "Discover": Troy's 65 BINs are co-badged, and other clients save them as Discover. */
export function shownBrand(stored: string, number: string): string {
  const fromNumber = cardBrand(number);
  if (fromNumber === "Troy" && (!stored || stored === "Other" || stored === "Discover")) return fromNumber;
  return (stored && stored !== "Other" ? stored : fromNumber) ?? stored;
}

/** Troy is not in Bitwarden's brand list: it is shown from the number and never written to the item. */
export const storableBrand = (brand: string | undefined): string | undefined => (brand === "Troy" ? undefined : brand);

/** `4111 1111 1111 1111`; American Express reads 4-6-5. Non-numeric input is returned untouched. */
export function groupCardNumber(n: string): string {
  const d = digits(n);
  if (!/^\d+$/.test(d)) return n;
  return /^3[47]/.test(d) && d.length === 15 ? `${d.slice(0, 4)} ${d.slice(4, 10)} ${d.slice(10)}` : (d.match(/.{1,4}/g) ?? []).join(" ");
}

/** Shared duplicate-detection keys for saved cards and identities across background and offscreen workers. */
export const cardDedupKey = (number: string): string => number.replace(/\D/g, "");
const normPart = (s: string) => s.trim().toLowerCase();
export const identityDedupKey = (id: { firstName: string; lastName: string; address1: string; address2: string; postalCode: string }): string =>
  [id.firstName, id.lastName, id.address1, id.address2, id.postalCode].map(normPart).join("|");
