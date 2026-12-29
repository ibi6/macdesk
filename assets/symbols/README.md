# UI symbols

The Lucide SVGs are from the official `lucide-static` 1.96.0 npm package.
Package URL and verified SHA-512 integrity are recorded in `lucide/SOURCE.json`.
The upstream ISC/MIT license is retained in `lucide/LICENSE`.

Run `python tools/icons/generate.py` with `fonttools==4.69.1` to regenerate the
checked-in Direct2D path data. The generator converts SVG arcs and curves to
cubic paths without flattening them. Cargo builds use only the generated Rust.
The application caches one geometry per symbol, independent of size or color.

Lucide design reference: https://lucide.dev/contribute/icons/design-principles
