// What crosses between the service worker and the page's isolated world.

export interface FillResult {
  filled: boolean;
  reason?: "origin" | "noFields" | "noMatch" | "locked" | "error";
}

export interface PageLogin {
  url: string;
  username: string;
  password: string;
  /** The form's other filled values, account-like first: the save bar offers them as the username. */
  usernames?: string[];
  /** The form has a box for the account (filled or not): a sign-up, not a password reset that names none. */
  accountBox?: boolean;
}

export type ValueFormat = "digits" | "expCompact" | "expLong" | "yearShort" | "oneLine";

export interface ExecuteFill {
  /** The frame navigated away from this origin: never fill there. */
  origin: string;
  ops: { fieldId: number; value: string; format?: ValueFormat }[];
  /** Full verification code for split-cell OTP widgets that distribute digits on paste. */
  pasteCode?: string;
  /** Page load: only empty fields. */
  onlyEmpty?: boolean;
  /** Guided password change: abort the whole fill if any targeted field already holds a value. */
  allEmpty?: boolean;
  /** Each only once its password field got a value. A click target that is gone by then submits nothing. */
  submit?: { kind: "click"; fieldId: number; passwordFieldId: number } | { kind: "enter"; fieldId: number };
}
