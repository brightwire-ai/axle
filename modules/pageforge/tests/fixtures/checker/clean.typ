// C06 independence fixture: the fixed counterpart — same structure as
// the defect fixtures, every glyph inside its declared region, no
// stroke through text. ink-outside-regions and collision must pass.
#set page(width: 240pt, height: 180pt, margin: 0pt)
#metadata((region: "main", kind: "support", box: (x: 20, y: 20, w: 200, h: 40, page: 1), placeholder: false)) <region-main>
#place(dx: 20pt, dy: 24pt, block(width: 200pt, text(size: 14pt)[Inside the declared region]))
#metadata((region: "second", kind: "support", box: (x: 20, y: 100, w: 200, h: 40, page: 1), placeholder: false)) <region-second>
#place(dx: 24pt, dy: 110pt, text(size: 14pt)[Also contained])
