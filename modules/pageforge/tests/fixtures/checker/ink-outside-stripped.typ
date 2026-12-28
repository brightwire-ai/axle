// C06 independence fixture: same ink with ALL region metadata stripped: the checker
// must still fail every word closed (uninstrumented ink, PRD 6).
#set page(width: 240pt, height: 180pt, margin: 0pt)
#place(dx: 20pt, dy: 24pt, block(width: 200pt, text(size: 14pt)[Inside the declared region]))
#place(dx: 20pt, dy: 120pt, text(size: 14pt)[Stray text outside])
