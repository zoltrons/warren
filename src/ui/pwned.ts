// "Have I Been Pwned" password check with k-anonymity: only the first 5 hex digits of the SHA-1 leave
// the device, and the response is padded so its size does not reveal the match either.
import { fetchRange, parseRange, sha1Hex } from "../shared/pwned-range.ts";

/** How many times `suffix` appears in a range response (lines of `SUFFIX:COUNT`); padding rows count 0. */
export const countInRange = (body: string, suffix: string): number => parseRange(body).get(suffix) ?? 0;

export async function pwnedCount(password: string): Promise<number> {
  const hex = await sha1Hex(password);
  return countInRange(await fetchRange(hex.slice(0, 5)), hex.slice(5));
}
