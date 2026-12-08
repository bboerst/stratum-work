# Redesign mockup

`mockup.html` is the design the web redesign is built from ([#437](https://github.com/bboerst/stratum-work/issues/437)).
Open it in a browser; it is self-contained (no network). Its data is **illustrative**: invented pools (Pool A … Pool N),
providers and heights.

- **Square corners** are the design. The mockup's "Corners" switch (square / rounded) was for review only.
- **Blocks style B** (a slim cube with a lit top and a dark side) is the design. The "Blocks" switch (A / B / C) was for
  review only.
- The "Illustrative data" menu (simulate a new block, reconnecting) shows how the page moves; it is not a feature.

The tokens (colours, square corners, type) live in `web/app/globals.css` under "Redesign"; the redesign is behind the
`ENABLE_REDESIGN` setting (`.env.example`) until it replaces today's layout.
