# Image Localizer

A SillyTavern extension that makes character cards self-contained. `/li` downloads every remote image, video and audio file a card references, stores it under `/user/images`, and rewrites the links to point at the local copies.

## What `/li` does

- **Scans every field of the card.** That includes the description, personality, scenario, greetings and alternate greetings, example messages, creator notes, system prompt, lorebook entries and extension data. Regex patterns are left untouched.
- **Understands real-world markup:**
  - Markdown images, including titles, `<angle>` links, `=WxH` sizes, and nested `[![img](a.png)](b.png)` links.
  - The spaced form SillyTavern also renders, `![label] (url)`. `/li` rewrites it to the standard `![label](url)`, in the card and in the open chat.
  - Reference-style images (`![x][id]` with `[id]: url`).
  - HTML `src`, `srcset`, `poster` and `background` attributes, plus SVG `href`, in any attribute order and with any extra attributes.
  - CSS `url()` and `image-set()`, in `style=""` attributes and `<style>` blocks.
- **Edits in place.** Apart from removing that space, only the URL text changes, so Markdown stays Markdown and every attribute, style and quote style is kept.
- **Skips code.** URLs inside code blocks and inline code are left alone.
- **Saves only what changed.** Only modified fields are written back to the PNG, then the character and the open editor are refreshed.
- **Fixes the open chat.** Links in existing messages, swipes and extension data such as continue history are pointed at the local files. Local image paths that were mangled (for example, underscores stripped) are matched back to the real file.

Files go to `public/user/images/<Char_Name>/[<avatar number>/]<n>.<ext>`. The server downloads each file directly and checks its bytes. Files that turn out to be HTML error pages are rejected, as are SVGs that contain script. Identical files already in the folder are reused instead of saved again. Downloads run in parallel.

`/li dry=true` lists what would be downloaded without changing anything.

## Install

1. Install this repository as a third-party extension.
2. Copy `server/st-image-localizer.js` to `SillyTavern/plugins/st-image-localizer.js`.
3. Set `enableServerPlugins: true` in `config.yaml`.
4. Restart SillyTavern.

## Development

`npm test` runs the extractor and server tests with Node's built-in test runner.
