---
layout: home
hero:
  name: SaaSFoundryAI
  text: Robust engineering, from day one.
  tagline: >-
    A deterministic development harness for mixed human–AI teams, paired with a production-ready SaaS foundation. Use either independently or combine them, without rebuilding the stack and practices
    behind reliable software.
  actions:
    - theme: brand
      text: Set up the harness
      link: /getting-started/install-harness
    - theme: alt
      text: Explore the workflow
      link: /guide/workflow-system
    - theme: alt
      text: Start a SaaS project
      link: /getting-started/installation
---

<dl class="sf-proof-strip" aria-label="Product summary">
  <div><dt>Any SaaS codebase</dt><dd>one deterministic harness</dd></div>
  <div><dt>Up to 7 guarded stages</dt><dd>craftsmanship made operational</dd></div>
  <div><dt>6 agent profiles</dt><dd>one mixed-team contract</dd></div>
  <div><dt>1 ready foundation</dt><dd>optional SaaS accelerator</dd></div>
</dl>

<section class="sf-home-section">
  <span class="sf-home-eyebrow">THE DELIVERY CONTRACT</span>
  <h2>Guardrails live before the pull request.</h2>
  <p class="sf-home-lead">
    The team preset follows seven visible stages. Ticket nature activates explicit, guarded shortcuts for internal work, bundled changes and Epics. Humans approve intent and behavior; automation
    verifies the code; the connected board keeps the audit trail. GitHub Projects provides the complete v1 delivery contract; the Jira adapter covers part of it, and the Linear one is experimental.
  </p>

  <ol class="sf-status-flow" aria-label="SaaSFoundry team workflow with seven stages">
    <li>Backlog</li>
    <li class="sf-human-gate">Ready<span class="sf-gate-label">intent approved</span></li>
    <li>In progress</li>
    <li>AI testing</li>
    <li class="sf-human-gate">Human testing<span class="sf-gate-label">feature testing</span></li>
    <li class="sf-human-gate">In review<span class="sf-gate-label">code review</span></li>
    <li>Done</li>
  </ol>

  <p><strong>The gates say what humans actually do.</strong> Human testing validates the feature in a real runtime; In review reviews the ready pull request and its code. The agent can prepare evidence, but it cannot approve its own work.</p>

  <div class="sf-workflow-choice" role="list" aria-label="Available workflow configurations">
    <div role="listitem"><strong>Team · 7 statuses</strong><span>Separate feature testing and code review gates.</span></div>
    <div role="listitem"><strong>Solo · 5 statuses</strong><span>No separate Human testing; PR review is the human gate.</span></div>
    <div role="listitem"><strong>Custom · advanced</strong><span>Define and reuse board stages; extend the installed status documents and guards before relying on a custom delivery route.</span></div>
  </div>

  <dl class="sf-complexity-grid" aria-label="Complexity-adaptive rigor">
    <div><dt>bug</dt><dd>Direct fix + regression test</dd></div>
    <div><dt>low</dt><dd>Minimal analysis, fast execution</dd></div>
    <div><dt>medium</dt><dd>Structured plan + approval</dd></div>
    <div><dt>complex</dt><dd>Deep analysis + adversarial review</dd></div>
  </dl>

  <p><strong>Pay for rigor, not theatre.</strong> Ceremony scales with risk, so a typo does not consume the same context and review budget as an authorization change.</p>
  <p><a href="./getting-started/install-harness.html">Set up the harness in your repository →</a></p>
</section>

<section class="sf-home-section">
  <span class="sf-home-eyebrow">USE ONE · COMBINE BOTH</span>
  <h2>Independent by design. Faster together.</h2>
  <p class="sf-home-lead">
    Bring the harness to any SaaS codebase to make proven engineering practices deterministic. Use the prebuilt architecture on its own when you need the common product foundation. Combine both to
    start with robust delivery and robust software—without reimplementing either.
  </p>

  <div class="sf-pillar-grid">
    <a class="sf-pillar sf-pillar--harness" href="./guide/workflow-system.html">
      <span class="sf-card-index">01 / HARNESS</span>
      <h3>Deterministic development harness</h3>
      <p>Exemplary delivery practices become an inspectable project system. Developers and AI agents work as one team through shared SRS, tickets, skills, tests, human gates and pull requests.</p>
      <span class="sf-card-link">Explore the harness →</span>
    </a>
    <a class="sf-pillar" href="./features/built-in.html">
      <span class="sf-card-index">02 / FOUNDATION</span>
      <h3>Production-ready SaaS foundation</h3>
      <p>Authentication, tenancy, scoped RBAC, typed APIs, React, PostgreSQL and the operational baseline already work together before your first business feature.</p>
      <span class="sf-card-link">See what is built in →</span>
    </a>
  </div>
  <p><a href="./getting-started/install-harness.html">Use the harness with your existing codebase →</a></p>
</section>

<section class="sf-home-section">
  <span class="sf-home-eyebrow">MULTI-AGENT · PROVIDER-NEUTRAL</span>
  <h2>One project contract. Two complementary agentic layers.</h2>
  <p class="sf-home-lead">
    SaaSFoundryAI is not tied to Claude Code. The harness shares project rules with six coding-agent profiles. Separately, provider-neutral execution contracts let a host integration classify a
    subtask and qualify provider, runtime, model and reasoning-effort candidates that it explicitly supplies. Workflow complexity drives operational delegation and independent review today.
  </p>

  <div class="sf-agent-grid" role="list" aria-label="Supported coding-agent profiles">
    <span role="listitem">Claude Code</span><span role="listitem">Codex</span><span role="listitem">Gemini CLI</span>
    <span role="listitem">Kimi Code</span><span role="listitem">Qwen Code</span><span role="listitem">Generic coding agent</span>
  </div>

  <ol class="sf-execution-flow" aria-label="Adaptive execution planning flow">
    <li><strong>Classify</strong><span>mechanical, implementation, architecture or security</span></li>
    <li><strong>Require</strong><span>capabilities, context, privacy and minimum effort</span></li>
    <li><strong>Qualify</strong><span>provider + runtime + model + effort candidates</span></li>
    <li><strong>Plan</strong><span>primary agent, independent validation, retries and fallbacks</span></li>
    <li><strong>Integrate</strong><span>host-supplied candidates, budget, approval and dispatch</span></li>
  </ol>

  <p class="sf-boundary-note"><strong>The v1.1 boundary:</strong> the <code>sf</code> CLI routes delegated work by task kind. <code>sf agents route</code> names the model and effort for each kind, the generated tier agents carry them, and background agents deliver tickets only after the developer's consent. The CLI never installs provider accounts, copies credentials or invents unavailable candidates. The adaptive execution planning contracts are not automatically wired together with this routing: a host or integration must still supply their candidates, budget and dispatch.</p>
  <p><a href="./guide/routed-delegation.html">See routed delegation →</a> · <a href="./guide/agent-coexistence.html">See how agent hosts coexist →</a> · <a href="./guide/execution-planning.html">Inspect adaptive execution planning →</a></p>
  <p><a href="./getting-started/install-harness.html">Install the shared harness →</a></p>
</section>

<section class="sf-home-section">
  <span class="sf-home-eyebrow">WHAT SHIPS ON DAY ONE</span>
  <h2>The undifferentiated work is already done.</h2>
  <p class="sf-home-lead">
    Start with a coherent product rather than a pile of disconnected packages. Each capability below is generated, wired and documented as part of the same architecture.
  </p>

  <div class="sf-capability-grid">
    <a href="./features/built-in.html#authentication-and-session-lifecycle">Authentication & sessions</a>
    <a href="./features/built-in.html#tenant-account-and-entity-model">Tenant & account model</a>
    <a href="./features/rbac.html">Scoped RBAC</a>
    <a href="./features/built-in.html#invitations-and-account-reactivation">Invitations & reactivation</a>
    <a href="./features/built-in.html#postgresql-and-prisma">PostgreSQL & Prisma</a>
    <a href="./features/built-in.html#typed-api-contract">Typed API contract</a>
    <a href="./features/built-in.html#react-application">React application</a>
    <a href="./features/built-in.html#internationalization">Internationalization</a>
    <a href="./features/built-in.html#developer-experience-and-quality-gates">Tests, hooks & CI</a>
    <a href="./features/built-in.html#production-runtime">Docker runtime</a>
    <a href="./guide/monorepo-vs-multirepo.html">Monorepo or multirepo</a>
    <a href="./modules/email.html">Composable add-ons</a>
  </div>
</section>

<section class="sf-home-section">
  <span class="sf-home-eyebrow">CHOOSE YOUR INTERFACE</span>
  <h2>Ask your agent or run the command. Reach the same result.</h2>
  <p class="sf-home-lead">
    AI is an interface to SaaSFoundryAI, not a replacement for its CLI. Both paths use the same manifest, installers, validation and generated project.
  </p>

  <div class="sf-path-grid">
    <a class="sf-path-card" href="./getting-started/setup-paths.html#path-2-—-assistant-driven">
      <code>“Create my SaaS workspace”</code>
      <h3>Agent-assisted path</h3>
      <p>Describe the outcome. Your coding agent reads the project, asks only for missing decisions, then drives the explicit SaaSFoundry commands.</p>
      <span class="sf-card-link">Install the agent skill →</span>
    </a>
    <a class="sf-path-card" href="./getting-started/setup-paths.html#path-1-—-interactive-cli">
      <code>sf new --project-name my-product</code>
      <h3>Direct CLI path</h3>
      <p>Use the interactive flow or scripted flags. The CLI remains deterministic, inspectable and suitable for automation without a model in the loop.</p>
      <span class="sf-card-link">Open the CLI quick start →</span>
    </a>
  </div>
  <div class="sf-convergence">same project · same manifest · same guarantees</div>
</section>

<section class="sf-home-section">
  <span class="sf-home-eyebrow">EVIDENCE, NOT PROMISES</span>
  <h2>Built with the workflow it gives you.</h2>
  <p class="sf-home-lead">SaaSFoundryAI dogfoods its own harness. The generated product is exercised from browser to API to PostgreSQL across both supported topologies.</p>

  <div class="sf-evidence-grid">
    <div class="sf-evidence-card">
      <span class="sf-card-index">REAL PRODUCT PATHS</span>
      <h3>Browser → API → database</h3>
      <p>Live lifecycle tests cover authentication, invitations, tenant boundaries, scoped permissions, module control and account reactivation without external providers.</p>
    </div>
    <div class="sf-evidence-card">
      <span class="sf-card-index">SAFE EVOLUTION</span>
      <h3>Generate today. Update tomorrow.</h3>
      <p>Validated manifests, numbered migrations and conflict-aware updates let the foundation evolve without treating generated projects as disposable demos.</p>
    </div>
  </div>
</section>

<section class="sf-final-cta">
  <span class="sf-home-eyebrow">START AT YOUR ALTITUDE</span>
  <h2>Choose the layer you need. Keep the engineering standards.</h2>
  <p>Adopt the harness in an existing SaaS, start from the production foundation, or combine both. The common engineering decisions stay explicit and reproducible.</p>
  <div class="sf-final-actions">
    <a href="./getting-started/install-harness.html">Set up the harness →</a>
    <a href="./getting-started/installation.html">Generate the foundation →</a>
    <a href="./features/built-in.html">Inspect SaaS capabilities →</a>
  </div>
</section>
