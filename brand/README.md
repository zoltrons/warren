# Warren brand

**Name:** Warren in prose, `warren` in identifiers. **Tagline:** "Made for Vaultwarden." (tr: "Vaultwarden için yapıldı.")
**Voice:** warm, plain, a little playful; never corporate.
"Vaultwarden" appears only descriptively ("for Vaultwarden", "works with Vaultwarden"), never in the name or a logo.
No Bitwarden logo, shield or name in anything a user sees, except the attribution and the "Bitwarden JSON"
format name. Never put the rabbit inside a shield. No orange.

## Files

| File | What |
|---|---|
| `icon.svg` | **Master** icon: a rabbit peeking over a pink padlock, paws on its edge. Colors live only in its `<style>` block (classes `bg`, `rabbit`, `inner`, `eye`, `lock`, `keyhole`) |
| `wordmark.svg` | **Master** wordmark `warren`: hand-drawn rounded strokes, no font, pink `w` |
| `icon-light.svg`, `icon-locked.svg`, `icon-loggedout.svg`, `logo-horizontal-{dark,light}.svg` | Generated |
| `../src/icons/*.png` | Generated: manifest sizes and the toolbar icon per lock state |

Edit only the two masters (variants swap the icon's `<style>` palette), then run `node tools/icons.mjs` (add `--sheet out.png` for a contact sheet of
16/32/48/128 on light and dark toolbars). At 19 px and below the inner ears are dropped so the silhouette stays clean.

## Palette

| Role | Name | Hex |
|---|---|---|
| Vivid | Ear pink | `#FF4F7B` |
| Deep accent | Raspberry | `#C2113F` |
| Dark ground | Night cherry | `#2A0A1A` |
| Light ground / rabbit | Snow | `#FFF7F8` |
| Soft | Blush | `#FFD3DC` |
| Sparkle (small badges only) | Gold | `#FFC83D` |

### Inks

Six bright hues for content, halfway in OKLab between Dracula's (its light variant Alucard for light themes; the
blue from Tokyo Night, as Dracula has none) and Catppuccin's (Latte light, Mocha dark): a password's digits and symbols, status (success, warning, critical, attention) and monogram
tiles. The chrome keeps the one accent above. Each ink is tuned per theme to 4.5:1 on every surface
(`tools/check-contrast.mjs`). Still no orange: yellow takes its place.

| Ink | Light | Dark | Used for |
|---|---|---|---|
| Red | `#B51D31` | `#FF8793` | password symbols, critical |
| Green | `#246C14` | `#82E58A` | success, strong passwords |
| Blue | `#215BC0` | `#84ABED` | password digits |
| Violet | `#633EB8` | `#BE9DF0` | attention |
| Cyan | `#09687D` | `#8FDCE1` | tiles |
| Yellow | `#7C5906` | `#EDE797` | warning |

Text on a pink fill is night cherry (5.8:1). White text only on raspberry (6.1:1). Snow on pink (3.0:1) is for
large or decorative marks only; night cherry and raspberry are never paired. `tools/check-contrast.mjs` checks
these and every theme token pair; it runs in `npm run check`.

### In the interface

Three soft levels: a page of one flat color a step under snow (a deep night cherry by night), white or cherry cards lying
on it, and a bar that closes over the page once it scrolls. The accent (raspberry in light, a softened ear pink `#FF7390` in dark) marks a screen's
one main action, the caret and switches; other buttons are a wash of it. Shadows are wide and faint and never
take the accent's color; no gradients behind content, glows or glass. Item tiles use the six inks at full strength (`--tile-*` in
`popup.css`) under a snow letter, night cherry on yellow.

### Popup layout

Use the 4 px spacing grid (`--space-1` through `--space-6`), typography (`--fs-*`), icon (`--icon-*`), border (`--border-control`, `--edge-field`) and shape tokens in `src/ui/popup.css`. In the default popup, the search box, cards, filters and
footer actions share a 16 px page inset (`--page-inset`). Start card content and end dividers 12 px inside the card (`--card-inset`). Leave 12 px
between blocks and 8 px (`--related`) between a heading and its group. Compact mode tightens the vertical spacing while
keeping the same columns. Item details and their editor share the same label width and gap. Stack the labels
above their values when space is tight.

Use 8 px corners on fields and buttons and 12 px corners on cards and menus. Give the active field a 2 px
inset focus ring so typing never shifts its contents. Keep row dividers 1 px thick, inset 12 px inside cards.
Headings use 600 weight with tight tracking (`-0.015em`) and `text-wrap: balance`; section headers use 600 weight
with `0.01em` tracking so they separate cleanly from row subtitles.

### Controls

Use `.btn.filled` for the main action, `.btn.tonal` for a supporting action, `.btn.neutral` (bordered with `--border-control`) for an outlined secondary action, and `.btn.text` for a quiet one.
Dropdown pickers (`.select`) use a field-like surface and `--edge-field` hairline so choosing a value reads distinctly from tonal action buttons.
Buttons, choices and selects start at 32 px tall. Full-width actions and footer buttons start at 36 px.
Allow labels to wrap. Keep the smaller Fill action in vault rows so the item name leads.

Keep each control in place when its state changes. A selected option still responds to hover and press.
Disabled controls stay still. Give keyboard focus to one visible target at a time. For example, tabbing
from a password to its reveal button moves the ring to that button. Extend pointer targets only into
unused space between neighbors.

Run `node dev/preview/build.mjs && node dev/preview/audit.mjs` to check the layout in Helium.
`node dev/preview/shot.mjs` captures both themes. Set `HELIUM_PATH` if Helium is outside `~/Applications`.

## Store listing

**Title:** Warren: Vaultwarden Client

**Short description:** Made for Vaultwarden. A small, quick password manager that lives in your browser and talks
only to your own server.

**Description:**

> Warren is a password manager for people who run their own Vaultwarden. Point it at your server, sign in, and
> your logins, cards, passkeys and one-time codes are a click away. It fills forms, offers to save new logins,
> generates passwords, and locks itself when you step away. Your vault is decrypted only in memory and Warren
> talks to nobody but your server.
>
> Works with the latest Vaultwarden release.
>
> Warren is in early testing and may not be ready for wide use. It is provided as is, without warranty; the
> authors accept no liability for lost data or any other damage. Warren is an unofficial client and is not
> affiliated with Bitwarden, Inc. or the Vaultwarden project. License: GPL-3.0.

**Cover image (direction only, not produced):** night-cherry field, the icon large on the left with a soft blush
glow behind it, the horizontal `warren` wordmark and the tagline in snow on the right. One small gold sparkle
near an ear tip at most. No screenshots of other products, no shield shapes, no orange.
