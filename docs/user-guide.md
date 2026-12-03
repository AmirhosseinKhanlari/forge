# User guide

A tour of Forge, roughly in the order you'd use it on a real print.

- [The workspace](#the-workspace)
- [Talking to the AI](#talking-to-the-ai)
- [Generating a model](#generating-a-model)
- [The 3D viewer](#the-3d-viewer)
- [Comments on the model](#comments-on-the-model)
- [Editing](#editing)
- [Versions](#versions)
- [Supports](#supports)
- [Slicing](#slicing)
- [Print readiness](#print-readiness)
- [Assembly Studio](#assembly-studio)
- [Colour, add-ons and print quality](#colour-add-ons-and-print-quality)
- [Making parts and objects](#making-parts-and-objects)
- [Scanning a real object](#scanning-a-real-object)
- [Filament: tuning, stock and drying](#filament-tuning-stock-and-drying)
- [Selling prints](#selling-prints)
- [Renders, turntables and guides](#renders-turntables-and-guides)
- [Your printer](#your-printer)
- [Learning from real prints](#learning-from-real-prints)

---

## The workspace

![The Forge workspace](images/forge-overview.png)

- **Left: projects.** Each project is one thing you want to print. Right-click a project, or use its **•••** button, to rename, pin, show it in Finder or delete it (it goes to the Trash).
- **Middle: the chat.** Talk to the AI, see what it ran (tool chips), and approve paid work on cost cards.
- **Right: the viewer.** The model on your printer's bed, to scale. The top bar switches view modes and shows supports. The bottom toolbar holds every tool. The card in the corner shows size, faces, volume, whether the mesh is closed, and the printer.

Panels remember where you were. Switching projects or panels keeps the open tab, your settings and any job still running.

## Talking to the AI

The agent is Claude, running through the Claude Agent SDK with your own Claude Code login, so there's no API key and no extra bill. Pick the model and effort in **Settings → AI reasoning**. OpenAI can be used instead, with your key.

It has 63 tools: reading the project, looking at the model from any angle, mesh edits, Python scripts on the mesh, parametric parts, maker objects, textures, photo painting and scans, slicing, readiness checks, supports, Assembly Studio, filament tuning, pricing, renders, and generation (behind cost cards). Ask in plain language:

- *"Will this print well on my P2S?"*
- *"Scale it to 120 mm tall and slice it."*
- *"Cut it so the front prints without supports."*
- *"Make the antler tips sturdier."* (add a comment pin first)

The overview screenshot above is a real exchange. The agent sliced the reindeer, scored it 89/100, and named the two things that matter: thin antler tips that cool too fast, and stringing. It changed nothing until asked.

**Draft-then-refine** (Settings) has the agent generate cheap drafts from several providers, compare them with your photo, and spend full credits only on the winner.

## Generating a model

![Image to 3D](images/generate-drawer.png)

Open **Image to 3D**, or just ask the AI. Forge supports every option each provider documents:

| Provider | Highlights |
|---|---|
| **Meshy** | image, multi-image and text to 3D, refine, retexture, remesh, print repair, multicolour 3MF, auto-split, rig and animate, text and image to image |
| **Hyper3D Rodin** | Gen-2.5 tiers, multi-view, texture, low-poly (PolyGen), BANG parts, rigging, images |
| **Tripo** | v3 H and P series, multi-view, texture, smart low-poly, segmentation, rig and retarget, conversion |

**Every paid call goes through a cost card.** You see the exact credits and every option, and you can change the provider, the model or the options right on the card before approving. Nothing is charged until you click **Approve**.

![A cost card](images/cost-card.png)

Background removal for your photo runs on your Mac (Apple Vision, free). With **Take photos with your iPhone**, you scan a QR code and photos land straight in the project.

> **Rodin plans.** A Creator plan only has *Basic* API access (Gen-2.5 Low and Extreme Low, plus rigging). Forge learns your plan's access level and switches requests to a tier you can use.

## The 3D viewer

Switch view modes from the top-left menu:

| Mode | What it shows |
|---|---|
| Standard, Clay, Wireframe, Normals, X-ray | the model itself |
| **Wall thickness** | red: thinner than the nozzle can draw; orange: fragile |
| **Overhangs** | red: needs support; orange: steep and risky |
| **Sliced layers** | the real toolpaths, coloured by feature, with a layer slider |
| **Compare** | a heat map of what changed between two versions |

<p>
  <img src="images/view-sliced-layers.png" width="32%" alt="Sliced layers">
  <img src="images/view-overhangs.png" width="32%" alt="Overhangs">
  <img src="images/view-wall-thickness.png" width="32%" alt="Wall thickness">
</p>

**Model or 3MF.** The switch next to the view menu chooses what the viewer shows:

- **the model version** (for example `v12`): the mesh you edit, check and slice;
- **3MF**: a project file exactly as Bambu Studio will open it, with every part placed on the plate in its filament colour. Its card shows the parts per filament, the print time and grams (if it's sliced), the plate type, and a warning if the file is older than the model you're editing. Use **Open in Bambu Studio** to open that exact file.

The arrow lists every `.3mf` in the project (exports, slices, Assembly plates), newest first. **Always the newest** follows new files. When you or the AI export a new `.3mf`, the viewer switches to it. Picking a tool or another version switches back to the model.

The pillar button next to the menu shows the supports from the last slice, drawn on the model:

<img src="images/view-tree-supports.png" width="45%" alt="Tree supports on the reindeer">

## Comments on the model

Click the speech-bubble tool, click a spot on the model and type. Then:

- **Send** adds the pin to your next chat message.
- **Save** keeps it on the model.
- **×** or **Esc** cancels.

<img src="images/view-comment-pin.png" width="45%" alt="A comment pin on the Daena relief">

A pin gives the AI the exact 3D point and surface direction, plus two pictures: your view, and a straight-on close-up with the spot marked. So it knows exactly what you mean by "this column".

## Editing

All edits are local and free, and each makes a new version:

- **Scale** by height, longest side, percent or exact X × Y × Z.
- **Rotate**, **lay flat** (largest face, most stable, fewest supports).
- **Cut** with a plane (capped halves), **mirror / symmetrize**.
- **Repair** (close holes, fix non-manifold geometry), **hollow** with a drain hole, **smooth / simplify**.
- **Create**: bases and plinths with engraved text, name plates, keyring loops, wall-mount keyholes, magnet pockets, lithophanes, logo reliefs, threads, snap-fits, print-in-place hinges, and templates (planter, lamp shade, vase).
- **Protect a surface**: click a logo or face and supports are kept off it.
- **Python**: the AI can write and run trimesh/manifold3d scripts for anything the tools don't cover.

## Versions

The **version menu** (clock button, bottom left of the viewer) lists every version with its source. From there you can:

- open a version;
- **compare** two versions with a heat map;
- **delete** one with the trash icon. Its file goes to the macOS Trash, versions made from it point to its parent, and version numbers are never reused.

## Supports

![Supports panel](images/supports-panel.png)

Four modes:

- **Optimal.** Forge tries several orientations (as is, upside down, the best tilts) with no supports, supports only where needed, automatic supports and support fins. It slices every option in Bambu Studio and checks the real toolpaths. Options that print into air, drop detail or touch protected surfaces are rejected, and **the one with the least support wins**.
- **Manual.** Paint green where supports must go and red where they must never touch, with brush or region fill. **Suggest** pre-paints what's truly needed. Unsaved painting is kept if you switch away.
- **Automatic.** Bambu Studio decides, from the build plate or everywhere.
- **Fins.** Thin breakaway walls that stand 0.2 mm off the part, held by one-layer *tines* that snap off, added to the model so Bambu's own supports stay off ([support-fins](https://github.com/gittrahan/support-fins), MIT, run on your Mac). They usually need far less plastic than tree supports and touch the part only at the tines. They suit parts printed tilted or on edge best; very shallow overhangs get no fin, so Forge always slices and checks the toolpaths. The fins show in orange in the viewer.

| Fins setting | What it does |
|---|---|
| Placement | Auto: fins where a wall reaches. Full coverage: walls under every overhang Auto leaves bare |
| Overhang angle | how steep an overhang needs a fin (default 45°) |
| Gap to the part | air between fin and part: 0.2 mm for PLA, 0.3 mm for PETG |
| Wide-face coverage | how much of a wide flat underside gets walls. Forge uses 100%: at 50% the middle of a wide shelf is left to bridge, which the toolpath check flags |
| Tine grip | how strongly the tines hold the part |
| Sway braces | ribs that hold tall, thin parts steady |

On the reindeer, fins used 3.9 g against 10 g of tree supports, with nothing printed into air. If you edit the model, slicing with fins makes them again for the new version.

## Slicing

**Slice** runs the real Bambu Studio engine with your printer's system profile:

- layer height, including adaptive layers;
- supports, walls, infill and pattern, brim, seam;
- ironing and fuzzy skin, and height-range overrides;
- filament, and multicolour slots.

Re-slices keep your previous settings, so a change like anti-stringing doesn't reset your walls or infill.

The result card shows time, filament, support grams and cost (filament plus electricity), along with quick verdicts. **Open in Bambu Studio** opens the saved `.3mf`. It keeps every setting Forge used (supports, walls, infill, brim, plate) and is checked when saved.

## Print readiness

![Print readiness](images/print-readiness.png)

One click runs every check Forge has, including a real slice and an analysis of the toolpaths. The checks cover:

- closed mesh, fits the printer, loose bits, bed grip;
- wall thickness, overhangs, tip-over and wobble, strength along the layers;
- the slice itself, geometry the slicer dropped, printing into thin air;
- cooling of small layers, stringing, filament on hand, protected surfaces.

Every problem is located (click it to fly there) and has a fix. **Make printable** fixes what actually fails and keeps the result only if it's better. **Test the risky part first** slices just a 20 mm band around the worst problem.

![A model that is not ready yet](images/print-readiness-not-ready.png)

How the score works, and why fixes can't damage your model: [Print readiness](printability.md).

## Assembly Studio

![Assembly Studio](images/assembly-studio.png)

Split a model into parts that print without supports and go back together accurately:

- **Seams.** Suggested at natural necks and steps, set by hand, or split automatically to fit the bed.
- **Joints on every cut:**
  - dowel pins;
  - D-shaped keyed pegs that only fit one way;
  - round pegs;
  - magnet pockets;
  - M2, M3 or M4 heat-set screw holes;
  - flat faces for glue.
- **Parts:**
  - engraved part letters and an exploded view;
  - a fit and clearance check;
  - **Plate & slice all**, which puts every part (and the pins) on plates in one `.3mf`;
  - a PDF assembly guide.

Clearances come from your calibration, if you've measured your printer.

## Colour, add-ons and print quality

- **AMS colour painting.** Paint faces with brush, region fill or height bands in up to 8 filament slots. The slice is a real multicolour 3MF with grams per slot.
- **Print quality.** Adaptive layers, seam placement, ironing, fuzzy skin, scarf seams (the wall's start and end ramp into each other, so the seam almost disappears on round parts), and an "orient for strength" check for thin parts whose layers would snap.
- **Measure and scale.** The ruler in the viewer's bottom bar measures between two clicked points. Type the real length and **Scale model** resizes the whole model so that distance matches.

## Making parts and objects

The **Create** panel makes printable things locally, for free. Every result is a new version.

- **Parts** are exact, dimension-driven parts: brackets, project boxes with lids, spacers, cable clips, hooks, phone stands, knobs and hose adapters. Each value is a slider. Let go of one and the part rebuilds as a new version. In the chat, describe any part ("a wall bracket for a 32 mm pipe with two M4 screws") and the AI writes it as a parametric part you can keep adjusting.
- **Organize & decor:**
  - Gridfinity bins and baseplates.
  - Desk organizers.
  - Flexi snakes, which print in place.
  - Lithophane light boxes.
  - Two-colour signs and layered colour shadow boxes. For these, Forge plans the AMS filament swaps by height, and the slice panel shows them.
- **Texture** puts knurl, hex, voronoi, woven, wood, brick, stripe, stone or picture textures onto the surface. Choose the whole model, only the sides, or only the areas around pinned comments (for example a grip). The bottom stays flat.
- **Photo painting** turns a photo into a thin panel printed in 2–8 filaments that blend into a full-tone picture (the HueForge technique). Forge picks where the AMS swaps filament and shows a predicted preview.
  - Each filament needs its TD (transmission distance). Print the **TD test card** to measure it, then enter it under Settings → Filament.
- **Test fit** in Assembly Studio makes a small two-piece block with the same joint and clearance as your split. Print it in a few minutes before committing to a long multi-part print.

## Scanning a real object

In **Generate**, **Scan a real object from photos** turns 30–80 photos taken all around an object into a model on this Mac, using Apple Object Capture. It is free and nothing is uploaded.

- Take the photos with your iPhone: they go straight into the project.
- Or choose a folder of photos.

The model is repaired and laid flat. Its size comes from the photos, so measure one known edge with the ruler and scale the model to the real length. Shiny, transparent and very thin objects don't scan well.

## Filament: tuning, stock and drying

**Settings → Filament & costs**:

- **AMS sync.** With the printer connected, spools appear for what's loaded, and Bambu RFID spools report what's left.
  - After a print Forge sent finishes, its grams come off the spools it used. If the print stopped early, only the printed share comes off.
  - You get an alert when a spool drops below the low-stock limit.
- **Drying.** The AMS humidity is checked against each filament's limit. The readiness check and this page tell you when to dry the filament, and at what temperature.
- **Filament tuning.** Five short tests per filament, each made as its own project:
  - flow ratio, in two passes;
  - pressure advance;
  - temperature tower;
  - max volumetric speed.

  Slice and print the test, then type what you see (the best block's number, or a height in mm) into the card in the slice panel. The value is saved and used for every later slice with that filament.
  - Retraction isn't offered: the Bambu Studio command line can't change it by height.

## Selling prints

The slice card's **Selling it?** section shows what one item really costs:

- filament and electricity;
- printer wear and upkeep;
- reprints of failed prints;
- your time and packaging;
- the marketplace's fees (Etsy, eBay, Shopify, Amazon Handmade or direct).

From that it suggests a price with your margin, and shows the break-even price. Set your numbers under **Settings → Selling**. Fees change, so check your marketplace's current ones.

**Make listing pack** saves four renders and a `listing.md` with the size, material and price to the project's `listing` folder.

## Renders, turntables and guides

**••• → Renders, turntable video & guides** makes product shots in studio finishes (matte white, charcoal, forest, terracotta, gold), a 360° turntable as MP4 or GIF, and assembly guides.

![Studio renders](images/renders-gallery.png)

## Your printer

**Settings → Printer** sets the printer and nozzle, the build plate, calibration and the optional LAN connection.

![Printer settings](images/settings-printer.png)

- **Calibration.** Four quick test prints (overhang, joint clearance, smallest feature, bridging) record your printer's real limits, which the checks and joints then use.
- **Live status.** Over the LAN: progress, layer, temperatures and errors, read-only.
- **Print.** Uploads the last slice and starts it only after a native "Start this print?" confirmation that you click. The AI can never start, pause or stop a print.
- **Print monitor** (opt-in). Checks a camera frame every few minutes and alerts you on your Mac and phone (via ntfy) if something looks wrong. It never stops a print itself.
- **On-device failure detector** (opt-in). An open failure-detection model scores a camera frame every 30 s on this Mac. It is free and nothing is uploaded. It alerts you when the score stays high, and never pauses or stops a print.
  - Click **Set up** under Settings → Printer → Print monitor. Forge says what it will download, and asks first:
    - onnxruntime, for Forge's Python;
    - the Obico model, about 200 MB, AGPL-3.0, checked against its published SHA-256.
  - **Try it on a photo** shows how it scores a picture.

## Learning from real prints

The **print log** stores each print's outcome, problems and photos. When a print fails, the agent looks at your photos, diagnoses the cause and proposes a fix for the next attempt.
