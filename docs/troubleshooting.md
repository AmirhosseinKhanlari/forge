# Troubleshooting

### Rodin says `API_NO_ACTIVE_SUBSCRIPTION` even though I have credits
Your plan's API access doesn't cover that tier. Creator plans have *Basic* access, which covers Gen-2.5 Low and Extreme Low, plus rigging. Gen-2.5 Medium and above, Gen-2, Agentic, texturing, low-poly, BANG and images need Business or Unlimited. Forge learns this from the first rejection and switches to Gen-2.5 Low from then on. After upgrading your plan, re-save the Rodin key in **Settings → API keys** so Forge checks again.

### Meshy fails with no credits
Meshy needs credits for every generation (5–35 per model). Check your balance in the cost card or on meshy.ai. Rodin Gen-2.5 Low costs 0.5 credits per model.

### Settings look wrong when I open a Forge project in Bambu Studio
Projects sliced by current Forge versions mark every changed setting, and the readiness check fails if a file wouldn't keep them. Projects saved by older versions don't. Re-slice the project to write a corrected file. To check a file, look at three places in Bambu Studio:

- the Support tab: enable support, and the angle;
- the Strength tab: wall loops and infill;
- the plate type in the top bar.

### The readiness score seems wrong
Open the failing check: it shows where the problem is. Click an issue to fly there in the matching view mode. If a model you know prints well scores low, re-run **Check** after a slice. Some checks (bed grip, overhangs, small mesh holes) are only settled by the real slice. See [Print readiness](printability.md).

### "Thicken" refused to change my model
That's by design. Its thin areas sit against other surfaces (touching limbs, folds, close details), and pushing them outward would create new thin spots. Use **Keep thin details (Arachne walls)** on the "Nothing dropped" check instead, or scale the model up.

### Slicing failed with "slice.log not found"
The project folder was deleted or moved while a slice was running. Re-open the project and slice again.

### Computer use doesn't click or see Bambu Studio
Grant **Accessibility** and **Screen Recording** to Forge (or to Electron in development) in System Settings → Privacy & Security, then restart Forge.

### The AI says it can't run
The Claude backend uses your Claude Code login. Run `claude` in a terminal and make sure you're signed in. Or switch to OpenAI in **Settings → AI reasoning**.

### Mesh operations are slow on big models
Models over about 400k faces take longer for thickness checks, slicing and analysis: a detailed figure takes 2–4 minutes for a full readiness check. **Smooth / simplify** can reduce the face count first.
