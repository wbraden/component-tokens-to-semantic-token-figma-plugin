# Token Alias Converter (Figma Plugin)

This is a minimal no-build Figma plugin starter.

## Files
- `manifest.json`: plugin configuration
- `code.js`: main plugin logic
- `ui.html`: plugin UI

## Run in Figma (desktop app)
1. Open Figma desktop.
2. Go to **Plugins -> Development -> Import plugin from manifest...**
3. Select `manifest.json` from this folder.
4. Run it from **Plugins -> Development -> Token Alias Converter**.

## What it does
- Scans selected nodes and all descendants.
- Finds bound variables where the source variable name starts with `_`.
- Resolves alias chains to the first variable whose name does not start with `_`.
- Rebinds node properties to that final variable.
- Shows a summary with converted/skipped/error counts and detail lines.

## Notes
- Matching rule is strict: `variable.name.startsWith('_')`.
- Remote/unavailable alias targets are skipped and reported.
- Some binding targets (for example certain component property/text-range bindings) may be read-only/unsupported and are reported as errors.
