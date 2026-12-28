// PageForge 2.0 phase 1a.1 probe sample: region metadata + brand font.
#set page(width: 210mm, height: 148mm, margin: 12mm)
#set text(font: "Manrope", size: 11pt)
#metadata((region: "entry", kind: "headline", box: (x: 12, y: 12, w: 120, h: 40))) <region-entry>
#metadata((region: "support", kind: "body", box: (x: 12, y: 60, w: 180, h: 60))) <region-support>
= Probe headline in Manrope
This paragraph proves Manrope Regular embeds. #text(weight: 600)[SemiBold run.] #text(weight: 700)[Bold run.]
