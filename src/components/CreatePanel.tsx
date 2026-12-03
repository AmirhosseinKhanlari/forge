import { useEffect } from "react";
import {
  api,
  ensureProject,
  guard,
  setState,
  toast,
  useStore,
  usePanelState,
} from "../lib/state";
import type { AddonKind, GeneratorKind } from "../../shared/types";
import { Icon } from "./Icon";
import { MakersTab, PartsTab, PhotoPaintTab, TextureTab } from "./MakeTabs";

type Tab =
  "add" | "make" | "templates" | "parts" | "makers" | "texture" | "photo";
const NEW_TABS = ["parts", "makers", "texture", "photo"];

const ADDONS: { kind: AddonKind; label: string; icon: string; hint: string }[] =
  [
    {
      kind: "plinth",
      label: "Base",
      icon: "bed",
      hint: "A stand under the model, optional engraved text.",
    },
    {
      kind: "nameplate",
      label: "Name plate",
      icon: "comment",
      hint: "Raised text on a plate at the front.",
    },
    {
      kind: "keyring",
      label: "Keyring loop",
      icon: "target",
      hint: "A loop at the top for a key ring.",
    },
    {
      kind: "wallmount",
      label: "Wall mount",
      icon: "folder",
      hint: "Keyhole slots on the back for screws.",
    },
    {
      kind: "magnetBase",
      label: "Magnets",
      icon: "pin",
      hint: "Pockets under the base for magnets.",
    },
  ];
const MAKERS: {
  kind: GeneratorKind;
  label: string;
  icon: string;
  hint: string;
  image?: boolean;
}[] = [
  {
    kind: "lithophane",
    label: "Lithophane",
    icon: "image",
    hint: "A photo that appears when lit from behind.",
    image: true,
  },
  {
    kind: "relief",
    label: "Relief / logo",
    icon: "flame",
    hint: "A raised plaque from a logo or picture.",
    image: true,
  },
  {
    kind: "thread",
    label: "Thread",
    icon: "refresh",
    hint: "Bolt and nut that screw together.",
  },
  {
    kind: "snapfit",
    label: "Snap-fit",
    icon: "check",
    hint: "A clip and its socket.",
  },
  {
    kind: "hinge",
    label: "Hinge",
    icon: "mirror",
    hint: "Print-in-place hinge that moves right off the bed.",
  },
];
const TEMPLATES: {
  kind: GeneratorKind;
  label: string;
  icon: string;
  hint: string;
}[] = [
  {
    kind: "planter",
    label: "Planter",
    icon: "cube",
    hint: "Tapered pot with a drain hole.",
  },
  {
    kind: "lampshade",
    label: "Lamp shade",
    icon: "sparkle",
    hint: "For E14/E27 or LED puck lights.",
  },
  {
    kind: "vase",
    label: "Vase",
    icon: "layers",
    hint: "Twisted vase for vase mode.",
  },
  {
    kind: "keychain",
    label: "Keychain",
    icon: "target",
    hint: "Text keychain with a ring hole.",
  },
];

const PARAMS: Record<
  string,
  {
    key: string;
    label: string;
    type: "text" | "number" | "select";
    def: string | number;
    options?: string[];
  }[]
> = {
  plinth: [
    {
      key: "shape",
      label: "Shape",
      type: "select",
      def: "round",
      options: ["round", "rect", "oval"],
    },
    { key: "heightMm", label: "Height mm", type: "number", def: 6 },
    { key: "text", label: "Text (optional)", type: "text", def: "" },
  ],
  nameplate: [
    { key: "text", label: "Text", type: "text", def: "Name" },
    { key: "textHeightMm", label: "Letter height mm", type: "number", def: 8 },
  ],
  keyring: [
    { key: "outerDiameterMm", label: "Ring ⌀ mm", type: "number", def: 10 },
  ],
  wallmount: [
    {
      key: "screw",
      label: "Screw",
      type: "select",
      def: "M3",
      options: ["M3", "M4"],
    },
  ],
  magnetBase: [
    { key: "count", label: "How many", type: "number", def: 2 },
    { key: "diameterMm", label: "Magnet ⌀ mm", type: "number", def: 6 },
    { key: "heightMm", label: "Magnet height mm", type: "number", def: 3 },
  ],
  lithophane: [
    {
      key: "shape",
      label: "Shape",
      type: "select",
      def: "flat",
      options: ["flat", "curved", "cylinder"],
    },
    { key: "widthMm", label: "Width mm", type: "number", def: 100 },
  ],
  relief: [
    { key: "widthMm", label: "Width mm", type: "number", def: 80 },
    { key: "depthMm", label: "Depth mm", type: "number", def: 4 },
  ],
  thread: [
    {
      key: "kind",
      label: "Part",
      type: "select",
      def: "pair",
      options: ["pair", "bolt", "nut"],
    },
    { key: "diameterMm", label: "⌀ mm", type: "number", def: 10 },
    { key: "pitchMm", label: "Pitch mm", type: "number", def: 1.5 },
    { key: "lengthMm", label: "Length mm", type: "number", def: 20 },
  ],
  snapfit: [
    { key: "widthMm", label: "Width mm", type: "number", def: 8 },
    { key: "lengthMm", label: "Length mm", type: "number", def: 12 },
  ],
  hinge: [
    { key: "lengthMm", label: "Length mm", type: "number", def: 30 },
    { key: "widthMm", label: "Width mm", type: "number", def: 20 },
  ],
  planter: [
    { key: "topDiameterMm", label: "Top ⌀ mm", type: "number", def: 100 },
    { key: "heightMm", label: "Height mm", type: "number", def: 90 },
    {
      key: "style",
      label: "Style",
      type: "select",
      def: "ribbed",
      options: ["smooth", "ribbed", "faceted"],
    },
  ],
  lampshade: [
    {
      key: "socket",
      label: "Holder",
      type: "select",
      def: "E27",
      options: ["E27", "E14", "puck"],
    },
    {
      key: "pattern",
      label: "Pattern",
      type: "select",
      def: "waves",
      options: ["plain", "waves", "voronoi"],
    },
    { key: "heightMm", label: "Height mm", type: "number", def: 140 },
  ],
  vase: [
    { key: "heightMm", label: "Height mm", type: "number", def: 160 },
    { key: "twistDeg", label: "Twist °", type: "number", def: 120 },
    { key: "lobes", label: "Lobes", type: "number", def: 6 },
  ],
  keychain: [{ key: "text", label: "Text", type: "text", def: "FORGE" }],
};

export function CreatePanel() {
  const project = useStore((s) => s.project);
  const [tab, setTab] = usePanelState<Tab>(
    "CreatePanel.tab",
    project?.activeVersion && project.parametric?.[project.activeVersion]
      ? "parts"
      : project?.versions.length
        ? "add"
        : "parts",
  );
  const createTab = useStore((s) => s.createTab);
  useEffect(() => {
    if (!createTab) return;
    setTab(createTab as Tab);
    setState({ createTab: null });
  }, [createTab]);
  const [kind, setKind] = usePanelState<string>(
    "CreatePanel.kind",
    tab === "add" ? "plinth" : "planter",
  );
  const [values, setValues] = usePanelState<Record<string, string | number>>(
    "CreatePanel.values",
    {},
  );
  const [image, setImage] = usePanelState<string | null>(
    "CreatePanel.image",
    null,
  );
  const [inputs, setInputs] = usePanelState<string[]>("CreatePanel.inputs", []);
  const [busy, setBusy] = usePanelState("CreatePanel.busy", false);
  const fields = PARAMS[kind] ?? [];
  const needsImage = MAKERS.find((m) => m.kind === kind)?.image;

  useEffect(
    () =>
      setValues(
        Object.fromEntries((PARAMS[kind] ?? []).map((f) => [f.key, f.def])),
      ),
    [kind],
  );
  useEffect(() => {
    if (!project) return;
    api()
      .inputs.list(project.id)
      .then((l) => {
        setInputs(l);
        setImage((x) => x ?? l[0] ?? null);
      });
  }, [project?.id]);

  const list = tab === "add" ? ADDONS : tab === "make" ? MAKERS : TEMPLATES;
  const isNew = NEW_TABS.includes(tab);

  const go = async () => {
    setBusy(true);
    try {
      const p = await ensureProject(list.find((x) => x.kind === kind)?.label);
      const params: Record<string, unknown> = Object.fromEntries(
        Object.entries(values).filter(([, v]) => v !== ""),
      );
      if (tab === "add") {
        const r = await guard(() =>
          api().studio.addon(p.id, kind as AddonKind, params),
        );
        if (r) {
          setState({ project: r });
          toast(
            `${ADDONS.find((a) => a.kind === kind)?.label} added → ${r.activeVersion}`,
          );
        }
      } else {
        if (needsImage) {
          if (!image) return toast("Choose an image first", "error");
          params.image = image;
        }
        const r = await guard(() =>
          api().studio.generate(p.id, kind as GeneratorKind, params),
        );
        if (r) {
          setState({ project: r.project });
          toast(
            `Created ${r.project.activeVersion}${r.notes.length ? `. ${r.notes[0]}` : ""}`,
          );
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="row" style={{ marginBottom: 2 }}>
        <h3 style={{ flex: 1 }}>Create</h3>
        <button
          className="icon-btn"
          onClick={() => setState({ toolPanel: null })}
        >
          <Icon name="x" size={16} />
        </button>
      </div>
      <div className="desc">
        Add printable features to your model or make new parts. Everything is
        generated locally for free.
      </div>
      <div className="seg" style={{ marginBottom: 6, flexWrap: "wrap" }}>
        {(
          [
            ["parts", "Parts"],
            ["makers", "Organize & decor"],
            ["make", "Generators"],
            ["templates", "Templates"],
          ] as const
        ).map(([t, l]) => (
          <button
            key={t}
            className={tab === t ? "on" : ""}
            onClick={() => {
              setTab(t);
              if (!NEW_TABS.includes(t))
                setKind((t === "make" ? MAKERS : TEMPLATES)[0].kind);
            }}
          >
            {l}
          </button>
        ))}
      </div>
      <div className="seg" style={{ marginBottom: 12, flexWrap: "wrap" }}>
        {(
          [
            ["add", "Add to model"],
            ["texture", "Texture"],
            ["photo", "Photo painting"],
          ] as const
        ).map(([t, l]) => (
          <button
            key={t}
            className={tab === t ? "on" : ""}
            disabled={t !== "photo" && !project?.versions.length}
            onClick={() => {
              setTab(t);
              if (t === "add") setKind(ADDONS[0].kind);
            }}
          >
            {l}
          </button>
        ))}
      </div>
      {tab === "parts" && <PartsTab />}
      {tab === "makers" && <MakersTab />}
      {tab === "texture" && <TextureTab />}
      {tab === "photo" && <PhotoPaintTab />}
      {!isNew && (
        <>
          <div className="gen-grid">
            {list.map((x) => (
              <button
                key={x.kind}
                className={`gen ${kind === x.kind ? "on" : ""}`}
                onClick={() => setKind(x.kind)}
                title={x.hint}
              >
                <Icon name={x.icon} size={18} />
                {x.label}
              </button>
            ))}
          </div>
          <div className="help" style={{ marginBottom: 10 }}>
            {list.find((x) => x.kind === kind)?.hint}
          </div>
          {needsImage && (
            <div className="field">
              <label>Image</label>
              {inputs.length ? (
                <div
                  className="thumbs"
                  style={{ justifyContent: "flex-start" }}
                >
                  {inputs.slice(0, 8).map((f) => (
                    <div
                      key={f}
                      className={`t ${image === f ? "on" : ""}`}
                      onClick={() => setImage(f)}
                    >
                      <img
                        src={api().system.fileUrl(f)}
                        style={{ width: 54, height: 54 }}
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="help">Drop an image into the chat first.</div>
              )}
              <button
                className="btn sm ghost"
                style={{ marginTop: 6 }}
                onClick={async () => {
                  const p = await ensureProject();
                  const picked = await api().inputs.pickImages(p.id);
                  if (picked[0]) {
                    setInputs((l) => [...picked, ...l]);
                    setImage(picked[0]);
                  }
                }}
              >
                <Icon name="plus" size={12} /> Choose image
              </button>
            </div>
          )}
          {fields.map((f) => (
            <div className="field" key={f.key}>
              <label>{f.label}</label>
              {f.type === "select" ? (
                <select
                  className="select"
                  value={String(values[f.key] ?? f.def)}
                  onChange={(e) =>
                    setValues((v) => ({ ...v, [f.key]: e.target.value }))
                  }
                >
                  {f.options!.map((o) => (
                    <option key={o}>{o}</option>
                  ))}
                </select>
              ) : (
                <input
                  className="input"
                  type={f.type}
                  value={values[f.key] ?? f.def}
                  onChange={(e) =>
                    setValues((v) => ({
                      ...v,
                      [f.key]:
                        f.type === "number"
                          ? Number(e.target.value)
                          : e.target.value,
                    }))
                  }
                />
              )}
            </div>
          ))}
          <button
            className="btn primary lg"
            style={{ width: "100%" }}
            disabled={busy}
            onClick={go}
          >
            {busy ? (
              <span className="spin" />
            ) : (
              <Icon name="sparkle" size={15} />
            )}{" "}
            {tab === "add" ? "Add to model" : "Create"}
          </button>
        </>
      )}
    </>
  );
}
