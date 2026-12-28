// C06 independence fixture: glyph ink collisions.
// (1) glyph-to-stroke: a rule drawn through the text run (non-text ink
//     under glyph ink, no declared layering);
// (2) glyph-to-glyph across regions: text-a's ink reaches into text-b's
//     box and touches text-b's ink near the boundary.
#set page(width: 240pt, height: 180pt, margin: 0pt)
#metadata((region: "text-a", kind: "support", box: (x: 20, y: 20, w: 200, h: 40, page: 1), placeholder: false)) <region-text-a>
#place(dx: 24pt, dy: 28pt, text(size: 16pt)[Colliding words here])
#place(dx: 20pt, dy: 38pt, line(length: 180pt, stroke: 2pt + rgb("#331956")))
#metadata((region: "col-a", kind: "support", box: (x: 20, y: 100, w: 100, h: 40, page: 1), placeholder: false)) <region-col-a>
#metadata((region: "col-b", kind: "support", box: (x: 120, y: 100, w: 100, h: 40, page: 1), placeholder: false)) <region-col-b>
#place(dx: 60pt, dy: 110pt, text(size: 16pt)[MMMMMM])
#place(dx: 121pt, dy: 110pt, text(size: 16pt)[MMM])
