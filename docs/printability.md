# Print readiness

Forge's readiness check answers one question: **will this print work on my printer?** It combines geometry checks on the mesh with a real Bambu Studio slice and an analysis of the toolpaths that slice produced.

![Print readiness on the reindeer: 89, printable](images/print-readiness.png)

## The checks

| Check | Fails when | Warns when |
|---|---|---|
| **Solid, closed mesh** | the mesh has holes, so slicers fill or skip parts unpredictably | after a slice: small holes that Bambu Studio closed without losing anything |
| **Fits the printer** | it doesn't fit your printer's build volume | — |
| **One piece, no loose bits** | — | there are separate floating bodies, which print as spaghetti |
| **Grips the bed** | under 15 mm² of the mesh touches the plate | under 50 mm². After a slice, the real first layer decides: 150 mm² or more (supports plus brim) passes |
| **Walls thick enough** | more than 5% of the surface is thinner than one nozzle line | more than 5% is under 2 × nozzle, or more than 1% under one line |
| **Overhangs and floating regions** | — | regions start in mid-air or a lot of the surface overhangs. After a slice, a note only if the supports carry them |
| **Stays put while printing** | — | high tip-over or wobble risk (a brim is added automatically when slicing) |
| **Thin parts strong enough** | — | thin parts run along the layers in this orientation and may snap |
| **Slices in Bambu Studio** | the slice fails, or the saved project wouldn't keep Forge's settings | Bambu reports warnings |
| **Nothing dropped by the slicer** | a thin part or surface gets no toolpath across several layers | small, one-layer detail loss (cosmetic) |
| **No printing into thin air** | a sustained run of plastic has nothing under it | a few millimetres of droop |
| **Small layers cool in time** | — | more than 3 layers print in under 4.5 s, so tips can melt |
| **No stringing** | never: it's about settings and filament, not the model | the nozzle crosses open air a lot |
| **Enough filament** | your spool has less than the print needs | less than 30% to spare |
| **Protected surfaces stay clean** | supports touch a surface you protected | — |

Each problem lists where it is. Click it to fly there, often with the matching view mode (thickness, layers). Each problem also comes with a fix.

## The score

```
score   = 100 − (sum of failure weights) − min(sum of warning weights, 30)
verdict = not ready   if anything fails
          review      if the warnings add up to 10 or more, or the model wasn't sliced
          ready       otherwise
```

| Check | Failure costs | Warning costs |
|---|---|---|
| slices in Bambu Studio | 60 | 3 |
| fits the printer | 45 | — |
| grips the bed / no printing into air | 25 | 6 / 4 |
| closed mesh / nothing dropped | 20 | 5 / 3 |
| walls / filament / protected surfaces | 15 | 5 / 5 / — |
| loose bits, stability, overhangs, cooling, stringing, strength | — | 4, 4, 3, 3, 3, 2 |

Two consequences:

- **Notes can't sink a model.** All warnings together cost at most 30 points, so a model that only has notes scores 70 or more.
- **Real blockers dominate.** A model that won't slice or doesn't fit can't score well, whatever else is right.

A quick check without slicing is capped at 85 and never says "ready".

## How the thresholds were chosen

The first version of these checks was far too strict, and almost every organic model scored in single digits. The detectors were re-calibrated against real slices of models that printed well, and against these sources:

- **Wall thickness.** FDM design guides put the minimum wall at 0.8–1.2 mm, with features down to about one nozzle width. Meshy's printability repair thickens walls only when more than **5% of the surface** is too thin. Forge uses the same area rule instead of the single thinnest point, because every organic mesh has a near-zero tip somewhere.
- **Overhangs.** FDM guides give 45–50° without support. A layer edge that steps out up to about 0.9 mm from the one below still prints, with at most a slight droop. Plastic laid over a **support area** counts as supported: support lines are spaced apart on purpose, and the layer above bridges between them.
- **Bridges.** Bridges under about 10–15 mm print without sag when cooling is adequate. Only longer unsupported runs count.
- **Thin features.** Bambu Studio's classic wall generator drops features narrower than about two lines. **Arachne** keeps features down to about 0.1 mm (25% of a 0.4 mm nozzle). Forge offers "Keep thin details (Arachne walls)" as the fix and keeps Bambu's own Arachne defaults (0% values can make Arachne produce huge line widths on organic models).
- **Dropped geometry.** Slivers narrower than 0.2 mm are outline smoothing, not missing parts. Only losses that span several sampled layers count as failures.
- **Stringing.** Stringing comes from temperature, retraction and damp filament, not from the model, so it can't fail a model.

## Fixes that can't damage your model

Every fix that changes the mesh is checked against the version it came from, and **undone automatically** if it reshapes the model:

| Fix | Rejected when |
|---|---|
| **Repair** | volume changes more than 5%, size changes more than 1 mm, or the mesh is still open |
| **Clean up** | it removes more than 10% of the volume, or opens a closed mesh |
| **Thicken** | volume grows more than 15%, or the model grows more than 3 mm |

A rejected version stays in the version list, marked "(rejected)", and your model goes back to where it was.

**Thicken** also guards itself. It only keeps passes that clearly reduce the *thickness deficit* (thin area weighted by how much thickness is missing). It refuses outright when thin regions sit against other surfaces, like touching limbs or folds, because pushing them outward would only create new thin spots.

**Make printable** follows Meshy's analyse-then-repair approach:

1. A full check, sliced, as the baseline.
2. Only **failures** are fixed: clean-up (the base is flattened only if bed grip fails), repair, thicken.
3. If the slice still prints into air or drops detail: supports everywhere, or Arachne walls.
4. If the score didn't improve, **your model and slicer settings are put back exactly as they were**.

It never re-orients your model automatically. Turning a figurine upside down is your choice (use **Lay flat** or **Supports → Optimal**).

Slicer fixes (supports everywhere, Arachne, slower small layers, anti-stringing) are saved on the project, and every later slice keeps them. The readiness panel lists them, with a **Reset** link.

## Project files keep their settings

Bambu Studio only keeps a project's own setting for keys that are marked as changed from the system preset. Everything else falls back to the preset when the file is opened. After every export, Forge:

1. marks every setting it changed (supports, walls, infill, brim, seam, wall generator, filament temperatures and so on), including settings the preset doesn't define;
2. reads the saved file back and confirms each one is stored with the right value and marked, and that the build plate is right.

If anything wouldn't survive, the **Slices in Bambu Studio** check fails and says which setting.
