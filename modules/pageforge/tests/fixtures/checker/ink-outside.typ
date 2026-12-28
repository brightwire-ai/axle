// C06 independence fixture: declared region plus STRAY TEXT with no
// region. ink-outside-regions must fail on the stray ink.
#set page(width: 240pt, height: 180pt, margin: 0pt)
#metadata((region: "main", kind: "support", box: (x: 20, y: 20, w: 200, h: 40, page: 1), placeholder: false)) <region-main>
#place(dx: 20pt, dy: 24pt, block(width: 200pt, text(size: 14pt)[Inside the declared region]))
#place(dx: 20pt, dy: 120pt, text(size: 14pt)[Stray text outside])
