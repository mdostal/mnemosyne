// process-docs.config.mjs — the curated "Process / Design" section of the docs site.
//
// scripts/build-process-docs.mjs reads this file and renders it into
// docs/process/ (GitHub Pages serves docs/ from main). Only what is listed
// here gets published: the design story of each pass, not every
// per-epic artifact under .pHive/. Add a topic or a doc here, run
// `npm run docs:process`, and commit the regenerated docs/process/ with it;
// test/process-docs.mjs fails CI when the two drift apart.
//
// Paths are repo-relative. `docs` are Markdown files rendered into the site
// chrome; `mockups` are self-contained HTML sidecars copied verbatim so they
// open as live pages; `images` are linked from raw.githubusercontent.com on
// main rather than copied (the PNG/JPEG renders are several MB and already
// live in .pHive/).

export default {
  intro:
    "How Mnemosyne's design decisions were made. Each design pass generates several genuinely different options, " +
    "puts them in front of a panel of independent review lenses (accessibility, legibility, brand fit, build " +
    "feasibility, ...), synthesizes the feedback into a few finalists, and only then picks one: by the operator when " +
    "a human pick is required, otherwise as a written, reversible judgment call. The pages below are the curated " +
    "record of those passes; the full raw trail (every option and critique) stays in the repository under .pHive/design/.",
  topics: [
    {
      id: "ui-redesign",
      title: "Dashboard redesign",
      date: "2026-08-17 → 2026-08-18",
      status: "Operator confirmed: hybrid-rings-original-graph-colors",
      process: [
        "3 real HTML mockups (structural directions)",
        "7-lens review panel",
        "3 HTML finalists",
        "round-2 re-judge after fixing the defects the first round graded on",
        "operator pick",
      ],
      summary:
        "Three structural directions for the dashboard, built as real HTML rather than prose: grouped collapsible " +
        "clusters, a persistent sidebar with live status badges, and a flat document with a jump-chip nav. All three " +
        "synthesis agents independently converged on the jump-chip base. The operator then pointed out that two " +
        "directions had been graded down on fixable bugs rather than design merit, so they were hardened and re-judged " +
        "alongside a hybrid (finalist 3's status rings plus finalist 2's original graph colours). The re-judge was " +
        "adversarial: it found a new regression in one hardened candidate and an overclaimed fix in the hybrid. The " +
        "hybrid still won the glanceable-monitoring lens outright and was never disqualified on any lens; the operator " +
        "confirmed it as the base for the build-out.",
      mockups: [
        { src: ".pHive/design/mnemosyne-ui-redesign/round2/candidates/hybrid-rings-original-graph-colors.html", title: "Chosen: hybrid rings + original graph colours", note: "Round-2 winner, confirmed by the operator." },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-1.html", title: "Finalist 1: flat + status chips" },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-2.html", title: "Finalist 2: conservative fixes + scroll-spy" },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-3.html", title: "Finalist 3: status rings + collapsed Personas tail" },
      ],
      images: [
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-1.png", alt: "Finalist 1 rendered" },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-2.png", alt: "Finalist 2 rendered" },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-3.png", alt: "Finalist 3 rendered" },
      ],
      docs: [
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-1.md", title: "Finalist 1: rationale" },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-2.md", title: "Finalist 2: rationale" },
        { src: ".pHive/design/mnemosyne-ui-redesign/synthesized/finalist-3.md", title: "Finalist 3: rationale" },
        { src: ".pHive/design/mnemosyne-ui-redesign/round2/critiques/glanceable-monitoring.md", title: "Round 2: glanceable-monitoring critique (the deciding lens)" },
      ],
    },
    {
      id: "persona-ux",
      title: "Personas panel UX",
      date: "2026-08-16",
      status: "Shipped: Trust-Gated Unified Queue (synthesized option 2)",
      process: [
        "3 options",
        "7-lens review panel",
        "3 synthesized options",
        "written selection",
        "fidelity review of what shipped",
      ],
      summary:
        "How operators review, approve and manage agent personas. Three options went through seven lenses " +
        "(operator efficiency, onboarding clarity, accessibility, agent/provenance trust, information density, " +
        "design-language consistency, hierarchy legibility). The selection re-derived the comparison from the source " +
        "critiques instead of trusting each synthesis's self-reported scorecard, which surfaced the deciding difference. " +
        "After the build, a fidelity review compared the shipped panel to the chosen design section by section and " +
        "logged every deviation as accepted or flagged for follow-up.",
      docs: [
        { src: ".pHive/design/mnemosyne-persona-ux/selection.md", title: "Selection: why option 2" },
        { src: ".pHive/design/mnemosyne-persona-ux/synthesized/option-2.md", title: "The chosen design: Trust-Gated Unified Queue" },
        { src: ".pHive/design/mnemosyne-persona-ux/fidelity-review.md", title: "Fidelity review: shipped panel vs. design" },
      ],
    },
    {
      id: "icon-set",
      title: "Icon and mark",
      date: "2026-08-17",
      status: "Shipped: Ancient Urn, refined (operator pick)",
      process: [
        "10 genuinely distinct concepts",
        "7-lens review panel",
        "3 finalists",
        "operator pick",
        "production assets",
      ],
      summary:
        "Ten visual concepts, from a memory-spiral brain to concentric rings, judged on 16px legibility, " +
        "multi-resolution scaling, contrast, dark-UI fit, tab-bar distinctiveness, visual-language cohesion and " +
        "mythological brand fit. All three synthesis agents converged on the Ancient Urn: the one concept where the " +
        "Greek-antiquity silhouette and the \"holds memories, drawn from later\" metaphor are the same image. Five " +
        "lenses named the handles as its only weakness, so the shipped mark has thicker, wider-aperture handles. The " +
        "final pick was the operator's, never autonomous.",
      images: [
        { src: ".pHive/design/mnemosyne-icon-set/options/icon-08-ancient-urn-vessel.jpg", alt: "Concept 8: Ancient Urn (original render)" },
        { src: "ui/favicon.png", alt: "Shipped mark: refined urn" },
      ],
      docs: [
        { src: ".pHive/design/mnemosyne-icon-set/README.md", title: "The brief and the ten concepts" },
        { src: ".pHive/design/mnemosyne-icon-set/synthesized/finalist-2.md", title: "Finalist: Ancient Urn, refined" },
      ],
    },
  ],
};
