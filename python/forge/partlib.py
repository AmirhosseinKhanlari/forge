"""Built-in parametric parts (see parametric.py). Each one prints flat on the bed without supports."""

TEMPLATES: dict[str, dict] = {}


def _t(tid: str, title: str, description: str, code: str) -> None:
    TEMPLATES[tid] = {"title": title, "description": description, "code": code.strip() + "\n"}


_t("bracket", "L-bracket", "A corner bracket with screw holes and a stiffening gusset.", '''
PARAMS = {
    "width": {"default": 30, "min": 10, "max": 150, "unit": "mm", "label": "Width"},
    "leg_a": {"default": 40, "min": 15, "max": 150, "unit": "mm", "label": "Base leg"},
    "leg_b": {"default": 40, "min": 15, "max": 150, "unit": "mm", "label": "Upright leg"},
    "thickness": {"default": 5, "min": 2, "max": 15, "unit": "mm", "label": "Thickness"},
    "screw": {"default": "M4", "options": ["M3", "M4", "M5", "M6"], "label": "Screw"},
    "holes": {"default": 2, "min": 0, "max": 4, "step": 1, "label": "Holes per leg"},
    "gusset": {"default": True, "label": "Gusset"},
}

def build(p):
    t = p.thickness
    # printed on its side: the L lies flat in XY, the width goes up in Z (layer lines run along the bend)
    prof = cad.polygon([(0, 0), (p.leg_a, 0), (p.leg_a, t), (t, t), (t, p.leg_b), (0, p.leg_b)])
    body = cad.extrude(prof, p.width)
    if p.gusset:
        g = min(p.leg_a, p.leg_b) * 0.45
        tri = cad.polygon([(t, t), (t + g, t), (t, t + g)])
        gw = max(2.0, t * 0.8)
        body += cad.extrude(tri, gw).translate([0, 0, p.width / 2 - gw / 2])
    zs = cad.spread(p.holes, p.width - 2.5 * cad.screws[p.screw]["head"]) if p.holes else []
    hole = cad.screw_hole(p.screw, depth=t + 0.4, head="countersink")  # top at z = 0, pointing down
    for z in zs:
        zc = p.width / 2 + z
        # base leg: through Y, head recess on the inner face (y = t)
        body -= hole.rotate([-90, 0, 0]).translate([t + (p.leg_a - t) * 0.6, t + 0.01, zc])
        # upright leg: through X, head recess on the inner face (x = t)
        body -= hole.rotate([0, 90, 0]).translate([t + 0.01, t + (p.leg_b - t) * 0.6, zc])
    return body
''')

_t("enclosure", "Electronics box", "A box with screw posts and a matching lid (M3 screws or heat-set inserts).", '''
PARAMS = {
    "inner_x": {"default": 80, "min": 20, "max": 220, "unit": "mm", "label": "Inside length"},
    "inner_y": {"default": 50, "min": 20, "max": 220, "unit": "mm", "label": "Inside width"},
    "inner_z": {"default": 30, "min": 8, "max": 200, "unit": "mm", "label": "Inside height"},
    "wall": {"default": 2, "min": 1.2, "max": 5, "unit": "mm", "label": "Wall"},
    "corner": {"default": 4, "min": 0, "max": 15, "unit": "mm", "label": "Corner radius"},
    "fixing": {"default": "insert", "options": ["insert", "screw"], "label": "Lid fixing"},
    "cable_hole": {"default": 6, "min": 0, "max": 20, "unit": "mm", "label": "Cable hole ⌀ (0 = none)"},
}

def build(p):
    w = p.wall
    ox, oy, oz = p.inner_x + 2 * w, p.inner_y + 2 * w, p.inner_z + w
    r = max(0.5, p.corner)
    box = cad.rounded_box(ox, oy, oz, r) - cad.rounded_box(p.inner_x, p.inner_y, p.inner_z + 1, max(0.3, r - w)).translate([0, 0, w])
    post_d = 7.0
    px, py = p.inner_x / 2 - post_d / 2 + 0.5, p.inner_y / 2 - post_d / 2 + 0.5
    head = "insert" if p.fixing == "insert" else "none"
    lid_t = 2.4
    for sx in (-1, 1):
        for sy in (-1, 1):
            post = cad.cylinder(oz - w, d=post_d).translate([sx * px, sy * py, w])
            box += post
            box -= cad.screw_hole("M3", depth=8, head=head if head == "insert" else "none").translate([sx * px, sy * py, oz + 0.01])
    if p.cable_hole > 0:
        box -= cad.cylinder(w * 3, d=p.cable_hole).rotate([0, 90, 0]).translate([ox / 2 - w * 1.5, 0, w + p.cable_hole / 2 + 3])
    lid = cad.rounded_box(ox, oy, lid_t, r)
    lip = cad.rounded_box(p.inner_x - 0.6, p.inner_y - 0.6, 2.0, max(0.3, r - w - 0.3)) - cad.rounded_box(p.inner_x - 0.6 - 2.4, p.inner_y - 0.6 - 2.4, 3, 0.5)
    for sx in (-1, 1):
        for sy in (-1, 1):
            lip -= cad.cylinder(3, d=post_d + 0.8).translate([sx * px, sy * py, -0.5])
    lid += lip.translate([0, 0, lid_t])
    for sx in (-1, 1):
        for sy in (-1, 1):
            # countersunk from the lid's outer face (its underside as printed)
            lid -= cad.screw_hole("M3", depth=lid_t + 2.5, head="countersink").rotate([180, 0, 0]).translate([sx * px, sy * py, -0.01])
    return [box, lid.translate([0, oy + 10, 0])]
''')

_t("spacer", "Spacer / standoff", "A round or hex spacer for a screw.", '''
PARAMS = {
    "length": {"default": 10, "min": 1, "max": 100, "unit": "mm", "label": "Length"},
    "outer": {"default": 8, "min": 3, "max": 60, "unit": "mm", "label": "Outer ⌀"},
    "screw": {"default": "M3", "options": ["M2", "M2.5", "M3", "M4", "M5", "M6"], "label": "Screw"},
    "hex": {"default": False, "label": "Hex outside"},
    "count": {"default": 1, "min": 1, "max": 16, "step": 1, "label": "How many"},
}

def build(p):
    seg = 6 if p.hex else None
    outer = max(p.outer, cad.screws[p.screw]["hole"] + 1.6)  # keep at least a 0.8 mm wall around the hole
    one = cad.cylinder(p.length, d=outer / (math.cos(math.pi / 6) if p.hex else 1), segments=seg)
    one -= cad.cylinder(p.length + 1, d=cad.screws[p.screw]["hole"]).translate([0, 0, -0.5])
    n = p.count
    cols = math.ceil(math.sqrt(n))
    gap = outer + 4
    return [one.translate([(i % cols) * gap, (i // cols) * gap, 0]) for i in range(n)]
''')

_t("cable_clip", "Cable clip", "A screw-down clip for a cable or tube.", '''
PARAMS = {
    "cable": {"default": 6, "min": 2, "max": 30, "unit": "mm", "label": "Cable ⌀"},
    "width": {"default": 10, "min": 5, "max": 30, "unit": "mm", "label": "Clip width"},
    "wall": {"default": 2, "min": 1.2, "max": 4, "unit": "mm", "label": "Wall"},
    "screw": {"default": "M3", "options": ["M3", "M4"], "label": "Screw"},
}

def build(p):
    r = p.cable / 2
    tab = cad.screws[p.screw]["head"] + 4
    # printed on its side: the profile (arch + tab) lies in XY, the clip width goes up in Z
    outer = cad.circle(r + p.wall).translate([0, r])
    inner = cad.circle(r).translate([0, r])
    arch = (outer - inner) - cad.rect(2 * (r + p.wall) + 1, r + p.wall + 1, center=False).translate([-(r + p.wall) - 0.5, -(r + p.wall) - 1])
    foot = cad.rect(2 * (r + p.wall) + 2 * tab, p.wall, center=False).translate([-(r + p.wall) - tab, 0])
    shape = (arch + foot) - inner
    clip = cad.extrude(shape, p.width)
    hole = cad.screw_hole(p.screw, depth=p.wall + 0.4).rotate([-90, 0, 0])  # through the foot along Y
    for sx in (-1, 1):
        clip -= hole.translate([sx * (r + p.wall + tab / 2), p.wall + 0.01, p.width / 2])
    return clip
''')

_t("hook", "Wall hook", "A screw-mounted hook. Printed on its side for strength.", '''
PARAMS = {
    "reach": {"default": 35, "min": 10, "max": 120, "unit": "mm", "label": "Reach"},
    "height": {"default": 60, "min": 25, "max": 200, "unit": "mm", "label": "Back plate height"},
    "width": {"default": 18, "min": 8, "max": 60, "unit": "mm", "label": "Width"},
    "thickness": {"default": 6, "min": 3, "max": 15, "unit": "mm", "label": "Thickness"},
    "lip": {"default": 12, "min": 0, "max": 40, "unit": "mm", "label": "Tip height"},
    "screw": {"default": "M4", "options": ["M3", "M4", "M5"], "label": "Screw"},
}

def build(p):
    t = p.thickness
    pts = [(0, 0), (t, 0), (t, p.height - p.reach * 0.2), (0, p.height)]
    back = cad.polygon([(0, 0), (t, 0), (t, p.height), (0, p.height)])
    arm = cad.polygon([(0, 0), (p.reach + t, 0), (p.reach + t, t), (0, t)])
    tip = cad.polygon([(p.reach, 0), (p.reach + t, 0), (p.reach + t, t + p.lip), (p.reach, t + p.lip)])
    fillet = cad.polygon([(t, t), (t + t * 1.5, t), (t, t + t * 1.5)])
    prof = back + arm + tip + fillet
    hook = cad.extrude(prof, p.width)
    for y in (p.height * 0.45, p.height * 0.85):
        hook -= cad.screw_hole(p.screw, depth=t + 0.4, head="countersink").rotate([0, 90, 0]).translate([t + 0.01, y, p.width / 2])
    return hook
''')

_t("phone_stand", "Phone / tablet stand", "A desk stand with a cable slot.", '''
PARAMS = {
    "angle": {"default": 65, "min": 45, "max": 80, "unit": "°", "label": "Lean angle"},
    "width": {"default": 70, "min": 30, "max": 200, "unit": "mm", "label": "Width"},
    "device": {"default": 12, "min": 6, "max": 25, "unit": "mm", "label": "Device + case thickness"},
    "height": {"default": 90, "min": 50, "max": 200, "unit": "mm", "label": "Back height"},
    "cable_slot": {"default": True, "label": "Cable slot"},
}

def build(p):
    a = math.radians(p.angle)
    t = 5.0
    depth = p.height * math.cos(a) + 40
    base = cad.polygon([(0, 0), (depth, 0), (depth, t), (0, t)])
    bx, by = 18 + p.device, t
    back_pts = [(bx, by), (bx + t, by), (bx + t + p.height * math.cos(a), by + p.height * math.sin(a)),
                (bx + p.height * math.cos(a), by + p.height * math.sin(a))]
    back = cad.polygon(back_pts)
    brace = cad.polygon([(bx + t, by), (depth - 2, by), (bx + t + p.height * 0.5 * math.cos(a), by + p.height * 0.5 * math.sin(a))])
    lip = cad.polygon([(6, t), (12, t), (12, t + 14), (6, t + 14)])
    prof = base + back + brace + lip
    stand = cad.extrude(prof, p.width)
    if p.cable_slot:
        stand -= cad.box(p.device + 4, 14, 14, center="xyz").translate([6 + (p.device + 12) / 2, t / 2, p.width / 2])
    return stand
''')

_t("knob", "Knob", "A knurled knob for a round or D-shaft, with a grub-screw hole.", '''
PARAMS = {
    "diameter": {"default": 30, "min": 10, "max": 80, "unit": "mm", "label": "Knob ⌀"},
    "height": {"default": 16, "min": 6, "max": 50, "unit": "mm", "label": "Height"},
    "shaft": {"default": 6, "min": 2, "max": 12, "unit": "mm", "label": "Shaft ⌀"},
    "d_flat": {"default": True, "label": "D-shaft flat"},
    "grip": {"default": 24, "min": 0, "max": 60, "step": 1, "label": "Grip ridges"},
}

def build(p):
    r = p.diameter / 2
    knob = cad.cylinder(p.height, r=r)
    knob += cad.cylinder(1.2, r=r - 1.2).translate([0, 0, p.height])
    if p.grip:
        ridge = cad.cylinder(p.height - 1, r=1.2, segments=16).translate([0, 0, 0.5])
        knob -= cad.polar(ridge, p.grip, radius=r + 0.4)
    bore = cad.cylinder(p.height * 0.75, d=p.shaft + 0.25).translate([0, 0, -0.01])
    if p.d_flat:
        bore -= cad.box(p.shaft, p.shaft, p.height, center="xy").translate([0, p.shaft * 0.5 + p.shaft * 0.35, -1])
    knob -= bore
    knob -= cad.screw_hole("M3", depth=r, head="insert").rotate([90, 0, 0]).translate([0, -r - 0.01, p.height * 0.35])
    return knob
''')

_t("hose_adapter", "Hose / tube adapter", "Joins two hoses or vacuum nozzles of different sizes.", '''
PARAMS = {
    "d1": {"default": 32, "min": 5, "max": 120, "unit": "mm", "label": "End 1 outer ⌀"},
    "d2": {"default": 25, "min": 5, "max": 120, "unit": "mm", "label": "End 2 outer ⌀"},
    "length1": {"default": 25, "min": 5, "max": 80, "unit": "mm", "label": "End 1 length"},
    "length2": {"default": 25, "min": 5, "max": 80, "unit": "mm", "label": "End 2 length"},
    "wall": {"default": 2, "min": 1.2, "max": 6, "unit": "mm", "label": "Wall"},
    "barbs": {"default": False, "label": "Barbs (for soft hose)"},
}

def build(p):
    taper = abs(p.d1 - p.d2) / 2 / math.tan(math.radians(40)) + 2   # 50° from horizontal: printable
    h = p.length1 + taper + p.length2
    outer = cad.revolve(cad.polygon([(0, 0), (p.d1 / 2, 0), (p.d1 / 2, p.length1), (p.d2 / 2, p.length1 + taper),
                                     (p.d2 / 2, h), (0, h)]))
    inner = cad.revolve(cad.polygon([(0, -1), (p.d1 / 2 - p.wall, -1), (p.d1 / 2 - p.wall, p.length1),
                                     (p.d2 / 2 - p.wall, p.length1 + taper), (p.d2 / 2 - p.wall, h + 1), (0, h + 1)]))
    part = outer - inner
    if p.barbs:
        for i in range(3):
            z = p.length1 + taper + 4 + i * (p.length2 - 6) / 3
            ring = cad.revolve(cad.polygon([(p.d2 / 2 - 0.1, z), (p.d2 / 2 + 1.2, z + 1.2), (p.d2 / 2 - 0.1, z + 3)]))
            part += ring
    return part
''')
