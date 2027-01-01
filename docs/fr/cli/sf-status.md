# sf status

Présentez l'état courant du projet SaaSFoundryAI et les préconditions du workflow : manifest, workflow, module SRS, Git, CLI qui répond, fichiers d'instructions des agents, routage, agents de palier,
lignes de release, de milestone et de stream avec leurs pull requests ouvertes, skills personnelles qui masquent celles du projet et, facultativement, CLI GitHub. Le rapport énonce des faits ; les
règles pour le lire sont dans les instructions du projet.

## Utilisation

```bash
sf status [--json] [--agent-friendly | --claude-friendly] [--check-gh] [--no-network]
```

## Options

| Option              | Description                                                                            | Valeur par défaut |
| ------------------- | -------------------------------------------------------------------------------------- | ----------------- |
| `--json`            | Rapport JSON ; code de sortie 1 si une vérification vaut `fail`                        | -                 |
| `--agent-friendly`  | Rapport Markdown d'initialisation pour tout hôte d'agent ; code de sortie 0            | -                 |
| `--claude-friendly` | Alias compatible de `--agent-friendly` ; les hooks existants continuent de fonctionner | -                 |
| `--no-network`      | Ignorer les contrôles dépendant du réseau                                              | -                 |
| `--check-gh`        | Vérifier la présence de `gh`, le CLI GitHub, dans `$PATH`                              | désactivé         |

## Préconditions

### Configuration

Ce que déclare le manifest et la présence des outils nécessaires autour de lui.

| Nom                | Vérification                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest`         | `.saasfoundry.json` existe à la racine du projet                                                                                                                                                                                  |
| `workflow`         | `workflow.tool` est défini et différent de `none`, et son adaptateur déclare un contrat (voir ci-dessous)                                                                                                                         |
| `jira-site`        | avec `workflow.tool: jira` seulement : aucune URL dans `workflow.projectUrl`, ni de ligne `Project URL` dans la section workflow des instructions (racine et applications). L'avertissement dit où il y en a une, jamais laquelle |
| `jira-credentials` | avec `workflow.tool: jira` seulement : quelle source porte les identifiants Jira et, avec le réseau, si Jira les accepte (voir ci-dessous)                                                                                        |
| `srs`              | `tools.srs.enabled` est actif avec un `rootPage` configuré ; ignoré si le module SRS n'est pas installé                                                                                                                           |
| `git`              | Le projet est un dépôt Git et son arbre de travail est propre                                                                                                                                                                     |
| `gh`               | Le CLI GitHub est présent dans `$PATH` ; contrôlé uniquement avec `--check-gh`                                                                                                                                                    |

La précondition `workflow` lit l'adaptateur de l'outil de workflow comme du texte, et ne l'exécute jamais (le rapport est produit à chaque ouverture de session). Elle est en `fail` quand l'adaptateur
de l'outil, dans le projet comme dans ce CLI, n'a pas de commande `capabilities`, ce qui est aujourd'hui le cas de `notion` et `linear` : les scripts du workflow refusent toute commande de ticket d'un
tel projet, avec le code 2. Sa remédiation nomme les outils utilisables. Elle suit les scripts sans exécuter l'adaptateur : un adaptateur installé qui ne déclare aucun contrat et n'est pas
l'adaptateur GitHub, ou qui déclare un contrat que les scripts ne savent pas lire (une autre version, une forme qu'ils refusent), est lui aussi en `fail`. Elle est en `warn` quand l'adaptateur GitHub
du projet est antérieur au contrat (une copie gardée à côté de son fichier `.saasfoundry.new`) : les scripts continuent de fonctionner avec lui, comme ils ne le font que pour cet adaptateur, et le
disent à chaque exécution, et `sf update` le rafraîchit. Un adaptateur qui a une commande `capabilities` et déclare quelque chose qui n'est pas un contrat n'est pas ce cas : les scripts le refusent,
et le rapport aussi. Elle est aussi en `warn`, en nommant la commande, quand l'adaptateur déclare son contrat sans une commande du socle que seuls certains passages lisent : les commandes dont une
garde la lit sont refusées et les autres fonctionnent. Elle est en `fail` quand la commande manquante est une de celles que tout passage de ticket lit (`update-status`, `status`, `get-labels`),
puisqu'aucun ticket ne peut bouger, sans attendre qu'un board soit rattaché pour le dire. Quand le texte d'un adaptateur ne dit pas ce qu'il déclare (une réponse construite à l'exécution), le rapport
reste `ok` et précise que la déclaration n'est connue qu'une fois l'adaptateur exécuté. Voir [le contrat d'adaptateur](/fr/workflow/github-integration#le-contrat-d-adaptateur).

La précondition `jira-credentials` n'existe que sur un projet Jira. Elle interroge l'adaptateur livré avec ce CLI, jamais un script du projet, et dit quelle
[source](/fr/skills/tool-skills#se-connecter) porte les identifiants : l'environnement, le trousseau du système, l'entrée de `sf tools add atlassian` ou le `.env`. Elle ne nomme jamais le compte, le
site, l'e-mail ni le jeton, en texte comme en JSON.

| Ce qu'elle trouve                                              | `--no-network` (début de session)                                                    | Avec le réseau (`sf status` seul)                      |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| Des identifiants utilisables                                   | `ok`, avec la source. On demande au trousseau s'il a l'élément, sans lire son secret | `whoami`, puis `verify` : `ok` si les deux réussissent |
| Une entrée dont le mode n'est pas 0600                         | `fail`                                                                               | `fail`, et rien n'est envoyé                           |
| Des identifiants inutilisables, un e-mail manquant par exemple | `fail`                                                                               | `fail`, et rien n'est envoyé                           |
| Aucun identifiant, ou un adaptateur sans réponse claire        | `warn`                                                                               | `fail`, et rien n'est envoyé                           |
| `whoami` ou `verify` ne réussit pas                            | pas essayé                                                                           | `fail`, avec le message ou les contrôles à corriger    |
| Aucune réponse de Jira en 30 secondes pour les deux            | pas essayé                                                                           | `fail`                                                 |

Sur un projet Jira, `sf status` seul appelle donc Jira à chaque fois, prend quelques secondes et sort avec `1` quand Jira est en panne. `--no-network` n'envoie rien.

### Instructions des agents

Ces contrôles déterminent si les agents de code déclarés par le projet (`sf agents list`) lisent `AGENTS.md` en entier. Chaque problème est un `warn` : l'agent démarre, mais sans tout ou partie des
règles du projet, et rien ne le signale dans l'hôte. Un contrôle est ignoré quand son agent n'est pas déclaré ; `instructionReferences` ne vise aucun agent et n'est ignoré que si la déclaration n'a
pas pu être lue.

| Nom                     | Vérification                                                                                                                                                                                                                                                                                                                                           | Remédiation                                                                                                                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `instructionShadowing`  | Claude Code : aucun `CLAUDE.md`, `.claude/CLAUDE.md` ni `CLAUDE.local.md` dans le projet, ses dossiers d'applications ou un dossier parent. Claude Code les lit à la place d'`AGENTS.md` ; chaque fichier trouvé est listé avec son chemin                                                                                                             | Reporter son contenu dans `AGENTS.md` puis le supprimer. `sf update` le fait pour les fichiers laissés par un ancien harness ; un fichier au-dessus du projet est à déplacer vous-même                                                            |
| `claudeCodeVersion`     | Claude Code : le `claude` du `$PATH` est en version 2.1.277 ou plus, la première qui lit `AGENTS.md`. Lu avec `claude --version`, en local et sans appel réseau, y compris avec `--no-network`. Ignoré si `claude` n'est pas dans le `$PATH`                                                                                                           | `claude update`                                                                                                                                                                                                                                   |
| `codexInstructionSize`  | Codex : ce que Codex charge à la racine et dans chaque dossier d'application doté d'un `AGENTS.md` tient dans `project_doc_max_bytes` : la valeur fixée par `.codex/config.toml`, sinon ses 32 Kio par défaut. Le calcul additionne chaque `AGENTS.md` (ou `AGENTS.override.md`) depuis la racine Git, et les fichiers qu'ils importent avec `@chemin` | Lancer `sf agents refresh` ou `sf update`, qui relèvent `project_doc_max_bytes` dans `.codex/config.toml` (voir [`sf update`](./sf-update.md#limite-dinstructions-de-codex)), ou déplacer le détail dans des docs ou skills cités par `AGENTS.md` |
| `instructionReferences` | Aucun agent en particulier : l'`AGENTS.md` du projet et de chaque application ne cite aucun `CLAUDE.md` qui n'existe pas, comme le font `apps/api/CLAUDE.md` ou une ligne d'arborescence `└── CLAUDE.md` après un déplacement par la version 1.1.0. Chaque mention est listée avec son fichier et sa ligne                                             | Faire pointer chaque mention vers l'`AGENTS.md` qui a remplacé le fichier, ou la supprimer. `sf update` les réécrit en déplaçant un `CLAUDE.md` ; un projet déjà déplacé se corrige à la main                                                     |

`--json` renvoie aussi les faits derrière ces contrôles sous `instructions` : les agents effectifs, les chemins qui masquent `AGENTS.md`, la version de Claude Code lue, les octets comptés par dossier
avec les fichiers qui les composent, plus `codexLimit` quand `.codex/config.toml` fixe `project_doc_max_bytes`, et les `CLAUDE.md` manquants qu'un `AGENTS.md` cite (`staleReferences` : fichier, ligne,
chemin tel qu'écrit et fichier visé).

### Le CLI qui répond

La sortie destinée aux agents nomme le CLI qui l'a produite sur une ligne `cli:`, juste après la ligne `project:`, et `--json` la porte sous la forme d'un objet `cli` : `cli: 1.1.0 (package)` pour un
package installé, `cli: 1.1.0 (development checkout: /chemin/vers/SaaSFoundry @ 415509ae)` pour un checkout lié. Le rapport n'énonce que des faits. Il ne se termine plus par un bloc « How to use this
output » d'impératifs : ce qu'il faut faire d'un `fail`, d'un `warn` ou d'un `skip`, et la règle selon laquelle la langue de la conversation n'est pas le signal de la langue des artefacts, se lisent
dans la section **Reading the project status** de la région générée d'`AGENTS.md`, là où se trouvent les autres règles.

Une release candidate (`X.Y.Z-N`, publiée sous le dist-tag `next`) dit son canal npm sur cette ligne : `cli: 1.6.0-1 (package, next channel)`. Le canal se lit dans la seule version qui s'exécute, il
est donc connu hors ligne : `--json` le porte sous `cli.release.channel` (`latest` ou `next`), de façon additive, pour un package publié. Un checkout de développement suit ses sources et n'a pas de
canal. Avec le réseau, `cli.release.distTags` porte aussi les tags `latest` et `next` du registre npm public (`null` quand il n'a pas répondu en trois secondes environ).

Trois préconditions lisent cet objet `cli`. Aucune n'exécute de processus.

| Nom          | Vérification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Remédiation                                                                                                                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cliVersion` | Le CLI n'est pas plus ancien que ce qui a écrit le projet en dernier : sa version est au moins le `version` du projet (le CLI qui l'a mis à jour en dernier), et la version du harness du projet ne dépasse pas celle que ce CLI installe. Les préversions se comparent comme le fait semver (`1.1.0-rc.1` est plus ancienne que `1.1.0`). Le détail nomme les deux numéros et le canal                                                                                                                                                                                                                                                                                                                 | `npm install -D saasfoundryai-cli@<version>` dans le projet (ou `npm install -g saasfoundryai-cli@latest`, ou `@next` quand une release candidate a mis le projet à jour en dernier) ; pour un checkout de développement, le mettre à jour puis y lancer `npm run build`            |
| `cliRelease` | Le CLI est sur la dernière release du canal npm qu'il suit. Sur `next` (une release candidate), `warn` quand la release publique de cette version, ou une plus récente, est sortie (`latest` est au moins le `X.Y.Z` de la candidate), et `warn` quand une candidate plus récente est sortie. Sur `latest`, une release publique plus récente est `ok`, avec sa commande dans le détail. Les dist-tags viennent du seul registre npm public, pas du registre que le projet configure. Un registre qui ne répond pas donne un `skip`, jamais un `fail`. Absente avec `--no-network` (donc du rapport de début de session), pour un checkout de développement et pour une version qui n'est pas du semver | Quitter `next` avec `npm install -D saasfoundryai-cli@latest` (ou `-g`), ou passer à la candidate plus récente avec `@next`, puis lancer `sf update`. Installer est la décision du développeur : demandez d'abord. `next` reste sur la dernière candidate après la release publique |
| `cliBuild`   | Dans le dépôt du CLI SaaSFoundryAI uniquement : `dist/index.js` existe et est plus récent que chaque fichier de `src/` (tests exclus), car `bin/sf.js` exécute `dist/` et rien ne le reconstruit après un pull. Elle compare les dates de modification : un pull, un checkout ou une modification locale se voient, et un build commité ensuite ne déclenche pas de fausse alerte. Absente de tout autre projet                                                                                                                                                                                                                                                                                         | `npm run build`                                                                                                                                                                                                                                                                     |

Les trois sont absentes quand l'appelant ne dit pas quel CLI s'exécute. Un CLI plus ancien que ces contrôles ne peut pas les rapporter, c'est pourquoi le hook de début de session ci-dessous cesse
d'exécuter un `sf` nu.

### Le hook de début de session

Claude Code exécute `sf status` pour vous au début d'une session et injecte sa sortie. Le hook de `.claude/settings.json` n'appelle pas un `sf` nu, c'est-à-dire ce qui vient en premier dans le PATH :
un SaaSFoundryAI plus ancien dont le rapport n'a pas les lignes `delegation:`, `routing:` et `local-ci:`, ou le CLI Salesforce. Il exécute le CLI que le projet résout, dans cet ordre :

1. `node_modules/.bin/saasfoundryai`, le CLI que le projet a installé ;
2. `bin/sf.js`, quand le projet est le dépôt du CLI SaaSFoundryAI lui-même (son `package.json` le nomme) et que `dist/index.js` est construit ;
3. `saasfoundryai` dans le PATH.

Le `node_modules/.bin/sf` d'un projet n'est pas essayé, car ce peut être le CLI Salesforce. Le hook se place dans `CLAUDE_PROJECT_DIR` (le dossier courant quand l'hôte n'en définit pas), exécute
`status --agent-friendly --no-network` avec l'avertissement de skills périmés réduit au silence, et termine toujours avec le code 0. Il affiche le rapport, et quand il ne peut pas en produire un, il
affiche un fait et non une instruction : `- cli: no SaaSFoundryAI CLI found (…)`, `- cli: bin/sf.js is not built (run npm run build); trying saasfoundryai on the PATH`, ou
`- status: <commande> exited <code>`.

`sf update` et `sf agents refresh` remplacent la commande `sf status --claude-friendly --no-network` nue qu'écrivaient les versions précédentes (voir
[`sf update`](./sf-update.md#capture-des-delegations-et-permissions-harness-v5)). Dans `.codex/hooks.json`, le même remplacement a lieu là où un projet a câblé la commande nue à la main ; aucun hook
n'est ajouté à un fichier qui n'en a pas.

### Le dépôt du CLI lui-même

Le dépôt du CLI SaaSFoundryAI exécute le harness géré sur lui-même et ne génère aucune application. Son manifest porte toujours `modules.email = { provider: "none" }`, que la migration de manifest 002
écrit dans tout manifest qui a un objet `modules`, y compris sans stack. Sur un projet `cli`, ce bloc avec un fournisseur `none` et aucun marqueur de base de données, de stockage ou d'analytics à côté
n'est pas une stack technique : le projet se lit `harness` (stack `absent`), pas `inconsistent`. Tout autre marqueur, ou un fournisseur d'envoi d'e-mails, reste lu comme contradictoire. Dans le dépôt
du CLI lui-même (le package nommé `saasfoundryai-cli` avec son `bin/sf.js` et son `src/`), la raison du profil le dit, et `sf status` ne propose aucun aperçu `sf update --target-profile full`.
`sf update` y continue de déposer les skills de stack.

### Workflow

La ligne `workflow:` (`Workflow:` dans la sortie lisible) nomme l'outil de workflow, puis le preset et ses statuts dans l'ordre et l'orthographe de `workflow.statuses` : une session qui lit le rapport
de début de session sait quels statuts existent sur le projet, Human testing compris :

```text
- workflow: github-projects (SaaSFoundry Solo: Backlog → In progress → AI testing → In review → Done)
- workflow: github-projects (SaaSFoundry AI Workflow: Backlog → Ready → In Progress → AI Testing → Human Testing → In Review → Done)
```

Avant la 1.3.0, la ligne ne nommait que l'outil (`workflow: github-projects`). Un manifest sans `workflow.template` affiche les statuts seuls (`github-projects (Todo → Done)`), et un projet sans outil
de workflow se lit `workflow: none`. Dans `--json`, `manifest.workflow` reste l'outil, et `manifest.workflowPreset` porte le reste : `{ "name": "SaaSFoundry Solo", "statuses": ["Backlog", …] }`,
`name` valant `null` quand le manifest n'enregistre aucun preset, et le champ entier `null` sans outil de workflow.

### Accord de délégation

Sur un projet doté d'un bloc harness, la sortie destinée aux agents porte une ligne `delegation:` et `--json` un objet `delegation` : l'accord du développeur pour déléguer la livraison des tickets à
des agents en arrière-plan (voir [`sf agents delegation`](./sf-agents.md#livraison-deleguee-des-tickets-sf-agents-delegation)). Une session l'apprend par le statut qu'elle lit déjà au démarrage. La
ligne indique la réponse effective, la couche dont elle vient et sa date, par exemple `delegation: allowed (shared, 2026-10-19T15:34:52.506Z)`. Quand un clone déroge au défaut de l'équipe, elle
devient `delegation: declined (local, <date>; shared team default: allowed)`, et `not-asked` tant que personne n'a répondu. Une réponse locale corrompue s'affiche `unreadable (…)` et ne fait jamais
échouer le statut.

### Routage automatique

Sur les mêmes projets, une ligne `routing:` (et un objet `routing` dans `--json`) indique où en est le routage dans ce clone (voir
[`sf agents routing`](./sf-agents.md#delegations-mesurees-et-routage-ajuste)). Elle commence par la grille et ce que le projet y remplace :
`grid v1, 2 overrides (multi-file-feature → plan; tier build for claude-code)` donne la version de la grille que ce CLI livre, puis une entrée par type que `modules.harness.routing` envoie vers un
autre palier et une par palier auquel il donne d'autres candidats (`grid v1, 0 overrides` quand le projet garde le routage livré). Un palier qui nomme un identifiant de modèle complet pour un agent de
code dont les candidats livrés nomment une famille (Claude Code : `haiku`, `sonnet`, `opus`) est **fixé** à cette version, pas à la version que Claude Code résout pour la famille, et la ligne le dit :
`tier plan for claude-code (pinned to claude-opus-5-5)`. Quand la version fixée est plus ancienne qu'une version que le catalogue de prix liste pour sa famille, la ligne dit aussi comment suivre de
nouveau la famille, comme une information et non un avertissement :
`tier plan for claude-code (pinned to claude-opus-5-5; claude-opus-5-6 is listed, to follow the family write opus in its place, then sf agents refresh --scope shared)`. Un projet qui voulait seulement
un autre effort écrit l'alias avec cet effort, et le palier suit de nouveau la famille ; une fixation sur la version listée la plus récente, sur une version que personne ne liste ou sur l'unique
version listée d'une famille ne dit rien. `--json` les porte dans l'objet `routing` sous `gridVersion` et `overrides` (`{ kinds: [{ kind, tier }], tiers: [{ tier, providers, pinned? }] }`, `pinned`
valant `[{ provider, model, newer?, family? }]`), à côté de `tierAgents` ([plus bas](#agents-de-palier)). La ligne continue avec les déplacements que l'ajustement a faits et que personne n'a encore
promus, pour qu'une session sache que la route qu'elle obtient n'est pas celle livrée, par exemple
`routing: grid v1, 0 overrides; 1 local automatic adjustment not promoted (multi-file-feature → fix for claude-code, escalate on 2026-10-20; sf agents routing report, promote or reset)`. Elle nomme un
type que l'ajustement a examiné et ne peut pas déplacer (`terminal-ci (claude-code) held: top-of-ladder since 2026-10-20`) et compte ceux qui attendent seulement des preuves. Elle dit aussi, pour
chaque agent de code déclaré, si les hooks qui enregistrent chaque délégation sont en place **et peuvent s'exécuter** : `claude-code capture enforced` seulement quand le hook est déclaré et que le CLI
du projet répond à `agents outcome capture` ; `capture hook declared but the CLI it reaches (<cli> <version>) cannot run sf agents outcome capture` sinon (installez `saasfoundryai-cli` dans le projet,
ou mettez à jour le `saasfoundryai` du PATH : d'ici là les délégations ne sont pas enregistrées) ; `capture hook declared but the CLI it reaches (<cli> <version>) is older than the project's harness`
quand ce CLI est antérieur à la version qui a mis le projet à jour en dernier ; `codex capture declared` quand le hook est là mais que Codex doit d'abord l'approuver ; `capture hook outdated` pour le
hook `sf` nu du premier build ou celui que la v1.1.0 ou la v1.2.0 a livré ; `capture hook missing` (`run sf agents refresh --scope shared`) ; ou
`capture unavailable (<raison> ; record its delegations with sf agents outcome record)` pour un hôte dont le profil ne déclare aucun hook, comme Kimi Code, dont les délégations s'enregistrent à la
main : la raison est celle que donne son profil pour n'en avoir aucun (voir [le bloc de capacités](./sf-agents.md#le-bloc-de-capacites-d-un-profil)). Les hôtes qui ont des hooks, et si l'un d'eux doit
d'abord être approuvé, viennent des profils. Une couche locale endommagée s'affiche `unreadable (…)` et ne fait jamais échouer le statut.

**Le CLI qu'atteint un hook n'est pas toujours celui qui écrit le rapport.** Un hook lance `node_modules/.bin/saasfoundryai`, puis le `bin/sf.js` de ce dépôt, puis `saasfoundryai` dans le PATH. Un
projet généré ne dépend pas de `saasfoundryai-cli` : ses hooks atteignent donc l'installation globale, qui peut être plus ancienne que le `npx saasfoundryai-cli@<version> status` que vous lancez. La
sonde résout le CLI comme le hook : elle écarte les entrées du PATH qu'un lanceur de paquets ajoute pour son propre processus (le cache de `npx`, tout `node_modules/.bin`), lit la version dans le
`package.json` de ce CLI et lui demande `--help` sur la commande du hook. `--json` porte le résultat sur chaque entrée de `routing.capture` et `routing.guard`, sous `cli` et `cliVersion` (additif).

### Le hook de garde

Le hook `PreToolUse` qui refuse l'échappatoire, le label de nature et (pour un agent délégué) la fusion qu'un agent s'applique de lui-même (voir [le hook de garde](./sf-agents.md#le-hook-de-garde))
laisse passer en cas d'échec, par conception : sans CLI qui ait `agents guard`, un appel passe sans contrôle. Son état n'est donc jamais silencieux. La ligne `routing:` le dit pour chaque agent de
code déclaré, après l'état de la capture, et `--json` le porte sous `routing.guard` (`[{ agent, state, cli?, cliVersion? }]`, additif) :

| État                    | Ligne                                                                                                                                                                                                                                                                                                            |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enforced`              | `claude-code guard enforced` : le hook est déclaré et le CLI qu'il atteint répond à `agents guard`                                                                                                                                                                                                               |
| `declared`              | `codex guard declared (Codex runs it once the .codex/ layer and the hook are trusted)` : Codex n'est jamais `enforced`                                                                                                                                                                                           |
| `declared-not-runnable` | `guard hook declared but the CLI it reaches (<cli> <version>) cannot run sf agents guard` : installez `saasfoundryai-cli` dans le projet, ou mettez à jour le CLI global                                                                                                                                         |
| `declared-outdated-cli` | `guard hook declared but the CLI it reaches (<cli> <version>) is older than the project's harness: upgrade it`                                                                                                                                                                                                   |
| `outdated`              | `guard hook outdated (run sf agents refresh --scope shared)` : le hook livré par la v1.2.0, qui sortait en silence sur un CLI incapable de l'exécuter                                                                                                                                                            |
| `missing`               | `guard hook missing (run sf agents refresh --scope shared)`                                                                                                                                                                                                                                                      |
| `not-enforced`          | `guard unavailable (<raison>)` pour un hôte dont le profil ne déclare aucun hook (Kimi Code lit ses hooks dans la configuration de l'utilisateur seulement ; les gardes du CLI refusent toujours). `guard not enforced` pour tout autre : son agent a pour consigne de demander au développeur, rien ne l'arrête |

Le texte du garde se termine par ce que fait le hook d'une ligne de shell qui n'est pas une commande simple (voir
[une ligne de shell qui n'est pas une commande simple](./sf-agents.md#une-ligne-de-shell-qui-n-est-pas-une-commande-simple)) : `; shell shape: refuse` par défaut (l'absence dans `.saasfoundry.json`
vaut `refuse`), ou `; shell shape: warn (…)` et `; shell shape: off (…)` quand `modules.harness.guard.shellShape` le dit, avec la commande qui rétablit le refus (`sf agents shell-guard refuse`).
`--json` le porte dans `routing.shellShape` (`"refuse" | "warn" | "off"`, additif, après `routing.guard`), et une valeur que le CLI ne connaît pas se lit `refuse`. La précondition `guardHook` nomme un
mode autre que le défaut dans ses détails (`claude-code enforced; shell shape warn`).

La précondition `guardHook`, « Guard hook stops an agent from bypassing a guard », est un **`fail`** quand le hook d'un agent atteint un CLI qui ne sait pas exécuter `agents guard`
(`declared-not-runnable`) : le garde paraît déclaré et chaque appel passe sans contrôle. Elle est un `warn` quand ce CLI exécute le garde mais est antérieur à la version qui a mis le projet à jour en
dernier (`declared-outdated-cli`) : il applique un jeu de règles plus ancien. Ce `warn` est voulu, pour qu'une version corrective ne fasse pas passer en `fail` tous les projets qui utilisent un CLI
global plus ancien. Dans les deux cas, les détails nomment le CLI et sa version, et la remédiation donne la commande pour le mettre à jour (`npm install -D saasfoundryai-cli@<version>` dans le projet,
ou `npm install -g saasfoundryai-cli@latest`). Elle est aussi un `warn` quand le hook est `missing` ou `outdated` (`sf agents refresh --scope shared`), `ok` sinon, et ignorée sans harness ou quand le
routage est illisible. La sonde demande au CLI que le hook exécuterait `agents guard --help` et ne lance rien d'autre.

### Erreurs de capture

Les hooks qui enregistrent les délégations s'exécutent avec leur sortie écartée et sortent avec 0 : une capture qui échoue (une charge illisible, un registre impossible à écrire, un ajustement de
routage sauté) ne laissait donc aucune trace, et le routage apprenait de moins de résultats qu'on ne lui en donnait. La capture journalise maintenant chaque échec dans `capture-errors.jsonl`, à côté
du registre dans le répertoire Git du clone (voir [capture et signaux](./sf-agents.md#capture-et-signaux)), et `sf status` compte les erreurs des **7 derniers jours**, si bien qu'un échec ancien
n'avertit pas pour toujours :

- la ligne `routing:` gagne `; 2 capture errors in 7 days, last 2026-11-06: <message>` **seulement quand il y en a au moins une** ; `--json` porte `routing.captureErrors` sous la forme
  `{ count, since, last? }`, où `last` est `{ at, host, event, stage, message }` (additif : un rapport construit sans le journal omet le champ) ;
- la précondition `captureErrors`, « Delegation capture records every run », est un `warn` avec le nombre, la dernière erreur et l'emplacement du journal, `ok` quand la fenêtre n'en contient aucune,
  et ignorée sans harness, quand le routage est illisible, ou pour un rapport qui n'a pas lu le journal. La remédiation renvoie au journal et à [`sf agents routing report`](./sf-agents.md#le-rapport),
  qui affiche le même nombre. Elle est aussi un `warn` quand le hook de capture atteint un CLI qui ne sait pas exécuter `agents outcome capture` ou qui est antérieur au projet, en nommant ce CLI et la
  commande pour le mettre à jour.

Les hooks écrivent eux-mêmes dans ce journal quand le CLI qu'ils atteignent échoue sur leur commande (une version ancienne sans `agents guard` ni `agents outcome capture` ; une version courante sort
toujours avec 0) : une entrée d'étape `cli`, comme `saasfoundryai cannot run agents guard (exit 1): upgrade saasfoundryai-cli in the project or on the PATH`, et la même ligne sur stderr, au lieu de
sortir en silence.

Il ne fait que lire le journal : rien n'est écrit, et un journal absent ou illisible compte pour vide, si bien que le statut n'échoue jamais à cause de lui. Hors d'un dépôt Git il n'y a pas de
journal.

### Exécutions sans version

Un palier qui nomme une famille (Claude Code : `opus`, `sonnet`, `haiku`) est mesuré par la version exacte que l'hôte dit avoir fait tourner. Une exécution pour laquelle l'hôte n'a déclaré aucune
version (une transcription absente, un identifiant qui ne peut pas être converti, un ARN Amazon Bedrock) est gardée dans le registre et le rapport mais n'est comptée dans aucune fenêtre : le routage
n'en apprend donc rien. `sf status` le dit quand cela arrive, en une ligne et seulement alors : la ligne `routing:` gagne
`; claude-code: 2 of its 5 runs of the last 7 days carry no version, so nothing is learnt from them (sf agents routing report)` pour chaque agent de code qui a au moins une telle exécution parmi
celles qu'un hook de l'hôte a enregistrées dans les 7 derniers jours (une exécution enregistrée à la main, et une remplacée par un arrêt plus tardif de son agent, sont laissées de côté). `--json`
porte `routing.versionless` sous la forme `[{ provider, runs, unversioned }]`, absent quand chaque exécution récente nomme sa version. Un palier qui fixe un modèle n'est pas concerné : une exécution
sans modèle se rabat sur lui. Comme pour les erreurs de capture, il ne fait que lire le registre, et un registre illisible ne dit rien.

### Versions valorisées comme une autre version

Une version que la table de prix de ce CLI ne liste pas (une version plus récente que le CLI) est valorisée, à la lecture du registre, comme la plus récente version listée de sa famille, et ce coût
est une estimation (voir [Un prix estimé](./sf-agents.md#un-prix-estime-pour-une-version-que-la-table-ne-liste-pas)). `sf status` nomme une telle version, en une ligne et seulement alors : la ligne
`routing:` gagne
`; estimated prices: claude-sonnet-5-7 priced as claude-sonnet-5-6 (sonnet), 2 runs of the last 7 days (the price table of this CLI does not list it, so their cost is an estimate: sf agents routing report)`
pour les versions qui ont une exécution enregistrée dans les 7 derniers jours (une exécution remplacée par un arrêt plus tardif de son agent est laissée de côté). `--json` porte
`routing.estimatedPrices` sous la forme `[{ version, pricedAs, family, runs }]`, absent quand chaque exécution récente est valorisée pour sa propre version. Une version que le projet valorise lui-même
dans `modules.harness.routing.adjust.prices` n'est pas concernée, ni une version d'une famille que la table ne liste pas, qui reste sans prix. Les prix et les surcharges de palier avec lesquels les
coûts sont lus sont ceux que **la branche de travail commitée** déclare, exactement comme `sf agents routing report` les lit, et non le manifeste du worktree où `sf status` s'exécute : un prix que
seul ce worktree déclare n'en est pas encore un, pour le statut comme pour le rapport. Une version dont le nom est clairement d'une autre famille que celle que son palier nomme (un `claude-opus-5-7`
non listé sur un palier qui nomme `sonnet`, ce que le paramètre `model` de l'outil Agent peut provoquer) n'est pas estimée : la ligne gagne
`; not estimated: claude-opus-5-7, 2 runs of the last 7 days on a tier of the sonnet family (it is of another family, so unpriced: declare its price in modules.harness.routing.adjust.prices; sf agents routing report)`,
et `--json` porte `routing.notEstimatedPrices` sous la forme `[{ version, family, ofFamily, runs }]`, absent quand il n'y en a pas. Comme les autres, il ne fait que lire le registre, et un registre
illisible ne dit rien.

### Agents de palier

Les agents de délégation que [`sf agents refresh`](./sf-agents.md#agents-de-palier) écrit sous `.claude/agents/`, `.codex/agents/` et `.kimi-code/agents/` portent chacun un modèle et un effort (un
fichier Kimi Code n'en porte aucun : la route nomme l'alias de modèle que passe un appel, et `sf status` ne lit pas votre configuration Kimi Code). Modifiez-en un, supprimez-en un, ou passez à un CLI
dont la grille est plus récente : une délégation s'exécute alors sur une route que le routage ne dit plus, sans que rien ne le signale dans l'hôte. `tierAgents` compare chaque agent de palier des
agents de développement déclarés que la grille route à ce qu'un refresh écrirait maintenant, d'après la grille que ce CLI livre et `modules.harness.routing`. Il se contente de lire les fichiers : il
n'exécute aucun code du projet et n'écrit rien. `--json` les liste sous `routing.tierAgents` sous la forme `{ path, state }`.

| État       | Signification                                                                                                                                                                                                                                                                                                          | Remédiation                                                                                                                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`       | Le fichier est exactement ce qu'un refresh écrirait                                                                                                                                                                                                                                                                    | Aucune                                                                                                                                                                                                                                                            |
| `missing`  | Le fichier n'existe pas                                                                                                                                                                                                                                                                                                | `sf agents refresh --scope shared`                                                                                                                                                                                                                                |
| `outdated` | Personne ne l'a modifié : le fichier est ce qu'un refresh précédent a écrit, et la grille ou les surcharges ont changé depuis                                                                                                                                                                                          | `sf agents refresh --scope shared`                                                                                                                                                                                                                                |
| `edited`   | Le fichier n'est ni le rendu ni une référence enregistrée (`fileHashes` dans `.saasfoundry.json`, ou l'inventaire privé de ce clone pour un agent de palier écrit par une configuration locale), ou aucune référence n'est enregistrée. Un lien, ou tout fichier qu'un refresh refuse de toucher, compte comme modifié | Le restaurer, ou reporter la modification dans `modules.harness.routing`, puis `sf agents refresh --scope shared`. Un refresh n'écrase jamais un agent de palier modifié : il écrit un fichier `.saasfoundry.new` ; supprimez le fichier pour qu'il soit régénéré |

Tout état autre que `ok` est un `warn` de la précondition `tierAgents`, qui liste les fichiers et donne la remédiation de chaque état. Elle avertit aussi, en disant quoi corriger, quand les agents de
palier ne peuvent pas être comparés du tout : des surcharges de `modules.harness.routing` qui ne se rendent pas, ou un inventaire privé illisible (`routing.tierAgentsIssue` dans `--json`). Elle est
ignorée sur un projet sans harness et quand aucun agent de développement déclaré n'a d'agent de palier.

### Pipeline CI local

Quand le projet déclare un pipeline local dans `.molten/project.json` (MoltenTerm), une ligne `local-ci:` (et un objet `localCi` dans `--json`) le nomme avec son nombre de jobs :
`local-ci: MoltenTerm pipeline (11 jobs)`. L'étape AI testing lance ce pipeline (`molten ci run <branche>`) quand `molten ci status` répond, et la suite npm sinon. `sf status` se contente de lire le
fichier : il n'exécute jamais `molten` ni aucun code du projet, et un fichier endommagé s'affiche `unreadable`, sans faire échouer le statut. La ligne est absente d'un projet qui ne déclare aucun
pipeline.

Un pipeline ne compte que si `ci.jobs` liste au moins un job. Un `.molten/project.json` qui ne contient que le nom et l'icône du projet, ou un `ci.jobs` vide, ne déclare aucun pipeline : la ligne
indique `local-ci: npm suite (.molten/project.json declares no CI job)` (`{ "runner": "npm", "reason": "no-ci-jobs" }` dans `--json`), et l'étape AI testing lance la suite npm.

Quand le projet a un workflow et que son code est sur GitHub, quel que soit l'outil des tickets, une ligne `local-ci gate:` (`local-ci-gate:` dans le rapport pour agents, `localCiGate` dans `--json`)
indique quels statuts de commit une pull request exige avant la revue et d'où vient cette liste : `workflow.localCi.requiredStatuses` (`2 statuses from workflow.localCi.requiredStatuses`), les jobs du
pipeline Molten (`11 local-<job> statuses derived from .molten/project.json`), ou le statut que l'agent publie une fois la suite du projet verte (`AI testing / Local CI, published by ai-status…`).
`{ "source": "manifest" | "manifest-none" | "molten" | "agent", "requiredStatuses": [...] }` dans `--json` ; une déclaration illisible s'affiche `unreadable (…)`. `sf workflow set-local-ci` enregistre
la liste.

La ligne suit l'endroit où la vérification « prête pour la revue » est placée (`ci.placement.prReady`, voir [`sf ci`](/fr/cli/sf-ci#placement)). Placée sur une machine qu'un exécuteur pilote, elle
ajoute d'où les statuts sont publiés (`2 statuses from workflow.localCi.requiredStatuses, published from mac-mini (ci.placement.prReady: mac-mini)`) ; placée sur GitHub, ou sur un runner auto-hébergé,
elle nomme à la place les vérifications obligatoires de la branche de base (`the required checks of the base branch on GitHub (ci.placement.prReady: github)`) ; et un placement que la porte ne peut
pas utiliser montre les statuts locaux avec la raison. `--json` ajoute `prReadyGate`
(`{ "resource", "mode": "statuses" | "forge", "via", "statuses", "overflow", "allowedProvenance", "recorded", "fallback" }`) à côté de `localCiGate`, qui garde sa forme.

### Contrôle des dépendances

Une ligne `dependency-scan:` (`- dependency-scan:` dans le rapport pour agents, un objet `dependencyScan` dans `--json`) montre le contrôle que le projet déclare dans `security.scan` de
`.saasfoundry.json` (voir [Sécurité des dépendances](/fr/guide/dependency-security#ou-le-controle-est-declare)) : son check, où son rapport est laissé, et si le `.molten/project.json` du dépôt dit la
même chose.

```
dependency-scan: Dependency security / Dependency security (report dependency-security-*/report.json, moltenterm; .molten/project.json: same)
```

| Ligne                                                                             | Sens                                                                                                |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `<check> (report <artefact>/<fichier>, <format>; <fichier>: same)`                | Le contrôle est déclaré et `.molten/project.json` déclare le même                                   |
| `...; .molten/project.json ci.security differs (sf security declare)`             | `.molten/project.json` déclare un autre contrôle : `sf security declare` montre les deux et demande |
| `...; .molten/project.json declares no ci.security (sf security declare adds it)` | Le dépôt a le fichier et aucune déclaration dedans                                                  |
| `installed, not declared (run sf update)`                                         | Le contrôle du harness est installé et rien ne le déclare encore                                    |
| `none declared`                                                                   | Aucun contrôle n'est installé ni déclaré                                                            |

Un dépôt sans `.molten/project.json` n'ajoute rien à la ligne : la CLI ne crée jamais ce fichier. `--json` porte
`{ "installed", "declared"?, "molten": [{ "repository", "file", "state", "message"? }], "choice"?, "found"? }` avec une entrée par dépôt (un multirepo les liste tous), `state` valant `same`,
`differs`, `absent`, `no-file` ou `unreadable`. Le statut ne fait que lire les fichiers : il ne lance jamais `molten` ni du code du projet, et un fichier qu'il ne sait pas lire s'affiche `unreadable`
sans faire échouer le statut. [`sf security scan status`](./sf-security.md#sf-security-scan) et [`sf security status`](./sf-security.md) affichent la même chose avec les checks déclarés.

#### Un seul contrôle par projet

Dans un projet où le harness installe un contrôle, la ligne dit aussi à qui est le contrôle que le projet lance, et quels contrôles le projet a déjà en plus de celui du harness (voir
[Un projet qui a déjà un contrôle](/fr/guide/dependency-security#un-projet-qui-a-deja-un-controle)) :

| Ajout à la ligne                                                                                   | Sens                                                                                                                                   |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `; scan choice: not asked: <checks> found, ask the developer, then sf security scan keep\|replace` | Le projet lance un contrôle, rien n'est enregistré, et le harness n'en installe pas un second. L'agent demande, puis lance la commande |
| `; scan choice: project (kept: <checks>)`                                                          | Le développeur garde le contrôle du projet                                                                                             |
| `; scan choice: harness`                                                                           | Le développeur utilise le contrôle du harness                                                                                          |

`--json` porte `choice` (`{ "scan", "decidedAt" }`) et `found` (`[{ "repository", "source": "workflow" | "declaration", "path", "check", "scanner" }]`). Avec des contrôles trouvés et aucun choix
enregistré, la précondition `dependencyScan` est un `warn` dont la remédiation est de demander au développeur, puis de lancer `sf security scan keep` ou `sf security scan replace`. Elle ne lit que des
fichiers locaux, donc elle tient avec `--no-network`, et elle disparaît une fois que le développeur a décidé, ainsi que dans un projet que le harness ne gère pas.

### Lignes

Dans un projet qui a une ligne en plus de sa branche de travail (une branche de release, de milestone ou de stream : voir [Trouver les lignes](/fr/guide/workflow-system#trouver-les-lignes)),
`sf status` liste les lignes dans l'ordre où elles sortent : la ligne de release, la branche de travail, les lignes de milestone, puis les streams. Le rapport pour agents a une puce par ligne sous
`## Lines`, le rapport humain les mêmes lignes sous `Lines`, et `--json` un objet `lines` :

```text
## Lines
- release rc-1.6.0: milestone v1.6.0, due 2026-12-31; open PRs: #1450 (draft)
- working develop: milestone v1.7.0, due 2027-01-31; 3 commits behind rc-1.6.0, 2 ahead; open PRs: #1452, #1453
- milestone milestone/1.8.0: milestone v1.8.0, due 2027-02-28; not behind develop; open PRs: none
- [warn] order-disagreement — The due dates order the open milestones 1.6.0, 1.8.0, 1.7.0, but their versions order them 1.6.0, 1.7.0, 1.8.0. The lines follow the due dates.
  - remediation: Fix the due date of the milestone that is wrong on the forge (or its title, when the version is): …
```

Chaque ligne dit, dans cet ordre et seulement quand il y a quelque chose à dire :

| Fait                 | Sens                                                                                                                                                                                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `milestone <titre>`  | Le milestone ouvert de la ligne avec son échéance (`no due date` s'il n'en a pas) ; pour la branche de travail, le milestone actif, ou `no active milestone` ; pour un stream, son libellé et les milestones qu'il possède                               |
| `local only`         | La branche existe dans ce clone et pas sur `origin` (ou `origin only`) ; `branch not created yet` pour une branche de travail qui n'existe nulle part. Dit seulement quand elle n'est pas à la fois ici et sur `origin`                                  |
| `3 commits behind X` | L'écart de la ligne avec la ligne qui la précède, par contenu : les commits de X dont le patch n'est pas sur la ligne, puis `, 2 ahead` pour ceux de la ligne. `not behind X` si rien ne manque ; `distance from X unknown` quand on ne peut pas le dire |
| `open PRs: #1, #2`   | Les pull requests ouvertes dont la base est la branche de la ligne, la plus ancienne d'abord, `(draft)` quand elles le sont ; `none` ; `not read` quand la forge n'a pas été interrogée ou n'a pas répondu. Au-delà de cinq, on compte (`and 2 more`)    |

**L'écart se mesure par contenu.** C'est le compte que fait `workflow-cli.sh content-behind`, avec la même primitive git (`git rev-list --left-right --count --cherry-pick --no-merges`), une fois pour
chaque paire de lignes : un rebase donne à un commit un nouvel identifiant et un squash atterrit en un seul commit neuf, donc comparer les identifiants lirait du travail rebasé comme manquant. La
ligne qui précède une ligne est celle au-dessus d'elle dans l'ordre ; un stream est hors du train de releases et se mesure à la branche de travail. Une ligne est lue comme `origin` l'a, à la date du
dernier fetch, et comme ce clone l'a quand elle n'est qu'ici ; rien n'est récupéré, donc `--no-network` les compte tout de même. Une première ligne n'a pas d'écart, ni une branche qui n'existe nulle
part, un historique que git ne sait pas lire, ou un clone superficiel, dont l'historique tronqué fausserait chaque compte : l'écart est alors `distance from X unknown`, et `null` dans `--json`.

**Ce qu'il interroge.** Le résolveur une fois (les branches via git, les milestones via l'outil de tickets du projet : [`sf workflow line list`](./sf-workflow.md#trouver-les-lignes-line-list) donne le
même rapport), et les pull requests ouvertes en un seul appel (`gh pr list --state open`, dix secondes au plus), seulement pour un projet dont le workflow est GitHub Projects et seulement quand il a
des lignes. Une forge qui échoue, ne répond pas à temps ou répond autre chose laisse les pull requests `not read`, et une note sous les lignes dit pourquoi ; le statut n'échoue jamais pour cela.

- **`--no-network`** n'interroge ni l'outil de tickets ni la forge. Les lignes sont déduites des noms de branches, dans l'ordre des versions, aucune n'est confirmée, chaque liste de pull requests dit
  `not read`, et une note le dit. Les écarts sont toujours là : git est local. Le hook de début de session tourne avec `--no-network` : les pull requests se lisent quand vous lancez `sf status`
  vous-même.
- **Pas de ligne, pas de section.** Un projet dont la seule ligne est sa branche de travail n'a pas de section `Lines`, `lines` vaut `null` dans `--json`, et la forge n'est pas interrogée pour les
  pull requests. Une branche qui correspond à un motif sans être une ligne (deux branches de release à la fois, un `milestone/next` égaré) est signalée par `sf workflow line list` ; elle ne crée pas
  de section.
- **Ce qui est dit.** Les erreurs (`[fail]`) et les avertissements (`[warn]`) du résolveur viennent après les lignes, chacun avec ce qu'il faut en faire, dont les avertissements d'ordre :
  `order-disagreement` (les échéances et les versions ordonnent les milestones différemment) et `line-out-of-order` (une ligne du mauvais côté de la branche de travail). Les informations sont laissées
  à `sf workflow line list`.
- **Texte non fiable.** Une branche, un titre de milestone, un message et un titre de pull request sont écrits par celui qui les a poussés ou ouverts : les caractères de contrôle de chacun sont
  remplacés par `?` et un nom est coupé à 80 caractères. Le rapport pour agents désigne une pull request par son numéro et n'en montre jamais le titre ; le rapport humain montre les deux.
- **`--json`** porte `lines` : le rapport de `sf workflow line list --json` (voir [Trouver les lignes](/fr/guide/workflow-system#trouver-les-lignes)), dont `sources` gagne `pullRequests`
  (`{ "source": "read" | "offline" | "unsupported" | "failed", "detail": string | null }`) et dont les lignes gagnent `pullRequests` (`[{ number, title, draft, url }]`, `null` quand elles n'ont pas
  été lues). Une erreur qui empêche de lire les lignes s'affiche `{ "error": "…" }`, et le reste du statut continue.

### Skills personnelles

Claude Code donne à une skill **personnelle** (`~/.claude/skills/<nom>`) la priorité sur une skill de **projet** (`.claude/skills/<nom>`), comme l'indique sa
[documentation des skills](https://code.claude.com/docs/en/skills). Une copie personnelle d'une skill du projet s'exécute donc à la place de celle que le projet versionne, et rien dans la session ne
le dit : un ancien `tool-saasfoundry` personnel gardait son propre `plan-milestone.sh`, et un `tool-github-projects` personnel répondait aux déclencheurs du `sf-tool-github-projects` du projet.
[`sf skill install`](./sf-skill.md#portee-par-defaut) écrivait par défaut dans `~/.claude/skills`, ce qui explique la plupart de ces copies.

La précondition `personalSkills` confronte les skills du dossier personnel à celles du projet (`.claude/skills`, plus les dossiers d'applications d'un multirepo). Chaque constat est un `warn` : la
session démarre quand même, avec des skills que le projet ne maîtrise pas. Elle ne lit que des dossiers et des fichiers : aucun processus, aucun réseau, donc elle répond aussi avec `--no-network`.

| Constat                       | Vérifie                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Même nom                      | Un dossier de `~/.claude/skills` qui porte le nom d'une skill du projet la masque, quel que soit son contenu. Quand les deux dossiers consignent un `.version` (`sf skill install` écrit `{ "cliVersion": … }` ; un simple texte de version est lu aussi), le détail dit si la copie personnelle est la plus ancienne. Une skill sans `.version` lisible est signalée sans affirmation sur son âge |
| Déclencheurs qui se recoupent | Une skill personnelle d'un autre nom qui reprend une expression entre guillemets des déclencheurs de la `description` d'une skill du projet, par exemple un `tool-github-projects` personnel qui cite `"create ticket"` à côté du `sf-tool-github-projects` du projet. Les expressions communes sont listées pour que vous jugiez chacune                                                          |

La remédiation nomme chaque dossier à supprimer, avec la commande : `sf skill uninstall --user` pour la copie `tool-saasfoundry` qu'a écrite `sf skill install`, `rm -r <dossier>` pour les autres. Rien
n'est supprimé à votre place : supprimer une skill personnelle est votre décision, et sortir le dossier de `~/.claude/skills` fonctionne aussi.

La vérification des déclencheurs est volontairement simple et déterministe. Ses limites :

- Elle compare les **expressions entre guillemets doubles** de la `description` du frontmatter (la partie que Claude Code utilise pour choisir une skill), en minuscules et espaces réduits. Les
  expressions de moins de trois caractères sont ignorées. Une seule expression commune suffit à signaler.
- Elle ne voit ni les paraphrases, ni les mots-clés sans guillemets, ni rien du corps de la skill : une skill personnelle qui concurrence sans citer la même expression n'est pas signalée.
- Elle peut signaler une expression générique que deux skills sans rapport citent par hasard. Le rapport liste les expressions, donc un faux positif s'écarte facilement.
- Elle ne regarde que `~/.claude/skills` face au `.claude/skills` du projet : les skills fournies par des plugins ou d'autres agents (`.agents/skills`) ne sont pas comparées.
- Un dossier personnel qui est un lien vers le dossier même du projet est une seule skill, pas un masquage ; il en va de même de tout l'ensemble quand vous lancez `sf status` depuis votre dossier
  personnel.

`--json` renvoie les faits sous `personalSkills` : `{ directory, checked, projectSkills, findings: [{ name, path, shadows?, overlaps }] }`, où `shadows` porte les deux versions et `older` quand elles
se comparent, et `overlaps` liste des `{ projectSkill, phrases }`. La précondition est absente quand il n'y a pas de manifest, et `skip` (jamais un échec) quand les dossiers ne se lisent pas.

### Exécution

Ces contrôles déterminent si le projet peut réellement **fonctionner**, ce qu'un manifest valide ne suffit pas à garantir. Un projet peut être parfaitement configuré sans avoir de `node_modules`, de
base de données accessible ni de client ORM généré. Auparavant, `sf status` le déclarait pourtant sain.

| Nom            | Vérification                                                                                                                           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `dependencies` | Workspace racine en monorepo, répertoires `api` et `web` sinon                                                                         |
| `database`     | Un service répond sur le port enregistré dans le manifest ; ignoré si le projet n'héberge pas sa base ou si `--no-network` est utilisé |
| `ormClient`    | Le client Prisma généré existe sous l'API                                                                                              |

Les trois contrôles sont ignorés pour un projet qui n'est pas une application générée, comme le dépôt du CLI lui-même.

Lorsqu'un contrôle échoue, [`sf resume`](/fr/cli/sf-resume) termine l'installation.

## Exemples

```bash
# État lisible par un humain, format par défaut
sf status
```

```bash
# JSON exploitable par des scripts
sf status --json
```

```bash
# Initialisation explicite dans n'importe quel agent de code
sf status --agent-friendly --no-network
```

## Codes de sortie

- `0` — toutes les préconditions sont satisfaites, ou l'une des options de sortie destinée aux agents a été utilisée ; ces options conservent le comportement sans échec requis par les hooks
- `1` — au moins une précondition vaut `fail` avec la sortie par défaut ou `--json`

La sortie destinée aux agents peut contenir des préconditions en échec tout en terminant avec succès. L'agent doit lire ces contrôles et agir en conséquence. Lorsque `--json` est combiné à une option
destinée aux agents, le JSON prime et le comportement de sortie compatible avec les hooks est conservé, comme avec l'ancien alias.

La liste des skills est un inventaire du système de fichiers ; elle ne prouve ni leur découverte native ni l'exécution des hooks. Utilisez
[`sf agents doctor`](./sf-agents.md#diagnostiquer-les-capacites-des-agents) pour distinguer les artefacts présents des capacités réelles de l'hôte.

## Voir aussi

- [`sf new`](./sf-new.md) — créer un projet et son manifest
- [`sf update`](./sf-update.md) — installer des modules supplémentaires, notamment le SRS
- [`sf workflow`](./sf-workflow.md) — configurer l'outil de workflow
