# Dépannage

Cette page regroupe les erreurs les plus courantes, leur cause et leur résolution. Si votre cas n'y figure pas, ouvrez une issue sur
[`DiamondForgeFr/SaasFoundryAI`](https://github.com/DiamondForgeFr/SaasFoundryAI/issues).

::: tip Commencez par le diagnostic local

Exécutez `sf status --no-network` dans le projet. La commande affiche le manifeste, les modules installés et les préconditions que le CLI vérifie avant d'agir.

:::

## `docker compose up` : réseau `saasfoundry-network` introuvable

**Symptôme**

```text
ERROR: Network saasfoundry-network declared as external, but could not be found.
```

**Cause** — Les projets générés rejoignent un réseau Docker externe commun à l'API, la base et éventuellement MinIO. Le fichier Compose ne crée pas ce réseau.

**Correction**

```bash
docker network create saasfoundry-network
docker compose up
```

Cette création n'est nécessaire qu'une fois par machine.

## `npm install` refuse la version de Node ou npm

**Symptôme**

```text
npm warn EBADENGINE Unsupported engine
```

**Cause** — Le CLI et les projets générés n'ont pas exactement la même version cible :

- le dépôt du CLI exige Node `>=22.0.0`, npm `>=10.0.0`, et son `.nvmrc` fixe actuellement Node `22.15.0` ;
- les applications générées demandent Node `24.19.0`, car elles imposent npm 11.

Utilisez toujours le `.nvmrc` du dépôt dans lequel vous vous trouvez.

**Correction**

```bash
nvm install
nvm use
node --version
npm --version
```

Ne forcez pas une installation contre `devEngines` : les builds et les commandes du projet continueront à refuser une version incompatible.

## Un hook de commit échoue avec `EBADDEVENGINES`

**Symptôme** — Dans un projet généré, `git commit` lancé depuis un client graphique ou un agent de code échoue, alors que les mêmes commandes passent dans votre terminal :

```text
npm error EBADDEVENGINES Invalid semver version ">=11.0.0" does not match "10.9.2" for "packageManager"
husky - pre-commit script failed (code 1)
```

**Cause** — Git lance les hooks avec le `PATH` du processus qui commite. Un client graphique ou le shell non interactif d'un agent place souvent en premier le Node par défaut de la machine (Node 22
avec npm 10), et non le Node 24 que nomme `.nvmrc`.

**Correction** — Depuis la 1.4.0, chaque hook source d'abord `.husky/project-node.sh`. Quand le Node du `PATH` est plus ancien que la version majeure de `.nvmrc`, il place en tête du `PATH` la version
installée par nvm (la version exacte, sinon la plus récente de la même majeure). Quand nvm n'en a aucune, le hook s'arrête et affiche le Node sous lequel il tourne, celui que demande `.nvmrc` et la
marche à suivre :

```bash
nvm install    # à la racine du projet : installe la version nommée par .nvmrc
```

Avec un autre gestionnaire de versions, placez ce Node en tête du `PATH` du commit. Ne contournez jamais l'erreur avec `--no-verify`. Un projet généré avant la 1.4.0 reçoit ce fichier avec
`sf update`.

## Un hook de commit échoue, ou ne tourne pas, dans un nouveau worktree

**Symptôme** — Dans un worktree ouvert pour un ticket (`git worktree add`, ou le worktree propre à un agent de code), le premier `git commit` échoue sur un paquet introuvable
(`eslint-plugin-prettier`, la CLI commitlint), ou passe sans qu'aucun hook ne tourne.

**Cause** — Un worktree ne contient que les fichiers suivis par Git : il n'a pas de `node_modules`. Les hooks n'y trouvent pas leurs outils, ou en trouvent une partie dans le `node_modules` d'un
dossier parent et échouent sur le premier qui manque. Sous husky 9, le répartiteur des hooks (`.husky/_`) est lui aussi créé par l'installation : un worktree qui n'a jamais installé ne lance aucun
hook.

**Correction** — Installez les dépendances dans le worktree avant son premier commit :

```bash
npm ci    # dans le worktree : environ 5 secondes et 230 Mo depuis un cache npm chaud pour cette CLI
```

Depuis la 1.4.0, `.husky/project-node.sh` arrête un hook lancé dans une copie de travail dont le `package.json` déclare des dépendances sans `node_modules`, et nomme cette commande. Partager le
`node_modules` de la copie principale par un lien n'est pas recommandé : le lockfile du worktree peut différer de celui de la copie principale, et une installation dans l'une change les dépendances de
l'autre.

## `.saasfoundry.json` est invalide

**Symptôme**

```text
✗ Manifest .saasfoundry.json failed schema validation
  /modules/email — must be one of: { "provider": "mailersend", … }, "none"
```

**Cause** — Chaque commande valide le manifeste avec AJV et `schemas/saasfoundry-manifest.schema.json`. Une faute de clé, une ancienne forme ou une édition manuelle incompatible échoue immédiatement.

**Correction**

1. Repérez le chemin JSON indiqué, par exemple `/modules/email`.
2. Comparez la valeur au schéma livré avec la même version du CLI.
3. Si le manifeste provient d'une ancienne version, exécutez `sf update` afin d'appliquer les migrations enregistrées.

Votre éditeur peut utiliser :

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/DiamondForgeFr/SaasFoundryAI/develop/schemas/saasfoundry-manifest.schema.json"
}
```

Le validateur n'invente aucune correction ; il désigne le champ à réparer.

## `sf update` crée des fichiers `*.saasfoundry.new`

**Symptôme**

```text
⚠ Conflict: file modified locally and in template — wrote new version to <path>.saasfoundry.new
```

**Cause** — Votre projet et le template ont modifié le même fichier. Le merge à trois voies préserve votre version et écrit la proposition à côté au lieu de l'écraser.

**Correction**

```bash
diff <file> <file>.saasfoundry.new
# Intégrez les changements voulus dans <file>, vérifiez-les, puis :
rm <file>.saasfoundry.new
```

Le sidecar ne réapparaîtra que si une nouvelle évolution du template rencontre encore un fichier localement modifié.

## Deux aperçus `sf update` de la même version ne concordent pas

**Symptôme** — `npx saasfoundryai-cli@<version> update --dry-run` prévoit des fichiers différents pour le même commit de votre projet sur deux machines, ou sous deux versions de Node.

**Cause** — Le `npx` de npm 10 exécute un paquet installé globalement qui satisfait la version demandée au lieu du paquet publié. Un checkout de développement lié par `npm link` porte le numéro de la
dernière release : il satisfait `@<version>`, et ce sont ses templates non publiés qui servent. npm 11 exécute le paquet téléchargé.

**Correction**

1. Lancez `sf --version`. Un checkout se nomme lui-même — `1.0.0 (development checkout: <chemin> @ <commit>)` — tout comme l'en-tête de `sf update` et le champ `cliChannel` du rapport
   `--dry-run --json`.
2. Pour utiliser le paquet publié, repérez le lien avec `npm ls -g --depth=0`, retirez-le avec `npm rm -g <nom>`, puis relancez la commande.

## Le serveur de dev web dit que `shared-config` « does not provide an export named … »

**Symptôme** — Dans un monorepo, `npm run dev` sert l'application web, mais une route qui importe depuis `@<projet>/shared-config` plante, et la console du navigateur affiche :

```text
Uncaught SyntaxError: The requested module '/@fs/…/packages/shared-config/dist/index.js' does not provide an export named 'STORAGE_LOGO_ALLOWED_MIMES'
```

`npm run build` fonctionne.

**Cause** — `shared-config` est compilé en CommonJS, car l'API l'exige. Le serveur de dev de Vite sert un paquet de workspace lié comme du source au lieu de le regrouper : le navigateur reçoit
`exports.X = …` et `__exportStar(require('./storage'), exports)` et ne peut pas lier un import nommé dessus. Cela échoue pour tous les noms, `SHARED_CONFIG_PLACEHOLDER` compris. Le build de production
n'est pas touché, car son bundler résout le CommonJS. Les projets générés avant la 1.3.0 n'ont pas de table `exports` dans `packages/shared-config/package.json`.

**Correction**

1. Lancez `sf update`. Le rafraîchissement des templates écrit le nouveau `packages/shared-config/package.json` si vous ne l'avez pas modifié, et un sidecar `.saasfoundry.new` sinon (voir plus haut).
   Aucune migration n'intervient et rien d'autre ne change.
2. Ou ajoutez la table à la main dans `packages/shared-config/package.json`, à côté de `main` et `types`, puis relancez le serveur de dev :
   ```json
   "exports": {
     ".": {
       "types": "./dist/index.d.ts",
       "browser": "./src/index.ts",
       "default": "./dist/index.js"
     },
     "./package.json": "./package.json"
   },
   ```

Vite lit alors le source TypeScript du paquet, et l'API continue de lire `dist/`. Ne contournez pas avec `optimizeDeps.include` dans `apps/web/vite.config.ts` : le serveur de dev garderait une copie
pré-regroupée des constantes et ignorerait vos modifications jusqu'à un redémarrage avec `--force`. Si vous avez déjà ajouté ce contournement, il continue de fonctionner après la mise à jour, mais
vous pouvez le retirer.

## Port déjà utilisé — 3000, 5173 ou 5435

**Symptôme**

```text
Error: listen EADDRINUSE: address already in use 0.0.0.0:3000
```

**Cause** — Un autre processus ou conteneur occupe le port. `sf new` choisit désormais le prochain port libre lorsqu'aucune valeur explicite n'est demandée et l'enregistre dans `ports` du manifeste.
Le problème concerne surtout un projet déjà généré dont le port a été pris ensuite.

**Correction**

```bash
lsof -i :3000 # ou :5173, :5435
kill <pid>

docker ps
docker stop <name>
```

Pour remapper, modifiez la variable `PORT` de l'API, `server.port` du frontend ou le mapping de `docker-compose.db.yml`, puis gardez `.saasfoundry.json → ports` cohérent. À la génération, `--db-port`,
`--api-port` et `--web-port` imposent un port ou échouent ; ils ne sont jamais déplacés silencieusement.

## Échec d'un hook Husky

**Symptômes**

```text
⧗ input: feat: my feature
✖ scope may not be empty [scope-empty]
```

ou la vérification de formatage en lecture seule échoue sur l'index Git.

**Contrôles**

| Hook         | Contrôle                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `commit-msg` | `commitlint` : `<type>(#<ticket>): <description>`, le ticket étant un numéro                                                                                 |
| `pre-commit` | le garde-fou de branche du workflow, puis `npm run test:staged`, validation ciblée et en lecture seule de l'index Git                                        |
| `pre-push`   | le garde-fou de branche sur chaque branche poussée, cohérence RC/tag et vérifications WIP ; les cycles Docker sont lancés explicitement pendant `AI testing` |

**Correction**

- Utilisez un message comme `feat(#317): calibrate SRS intent detector`. Le ticket est un numéro : `fix(#TBD): …` échoue sur la règle `ticket-reference`. Créez d'abord le ticket. Dans un projet dont
  les tickets ont des clés ([`set-ticket-key`](cli/sf-workflow.md#cles-de-ticket)), le scope est la clé, `fix(PROJ-12): …`, et l'en-tête ne contient aucun `#`.
- **`Workflow branch guard (#1232): commit refused on "…"`** (ou `push refused`) : la branche n'est pas l'une de celles que nomme le workflow, à savoir `.saasfoundry.json` → `workflow.branchNaming`
  (`feature/{N}-…`, `fix/{N}-…`, `rc-{version}`) et les branches principale, de travail et de release. Renommez-la d'après son ticket : `git branch -m fix/<N>-<description>`. Un HEAD détaché et une
  branche `worktree-agent-<id>` committent librement et sont contrôlés au push : poussez-les vers la branche du ticket, `git push origin HEAD:fix/<N>-<description>`. Pour une branche ponctuelle et
  voulue, le développeur pose `SF_WORKFLOW_BYPASS_BRANCH_GUARD=1` le temps d'une commande (voir les échappatoires du [système de workflow](guide/workflow-system.md#echappatoires)).
- Si Prettier signale un écart, exécutez `npm run format`, inspectez et indexez les modifications, puis relancez le commit. Le hook ne réécrit pas les fichiers.
- Corrigez les erreurs ESLint ou TypeScript, puis recommencez.
- N'utilisez pas `--no-verify` pour contourner une erreur ordinaire.

## `npm run lint` tourne pendant des minutes après un passage E2E ou de couverture

**Symptômes** — Dans une application générée, `npm run lint` reste à 100 % de CPU pendant des minutes, ou `npm run format` réécrit des fichiers sous `playwright-report/` ou `coverage/`.

**Cause** — Un passage Playwright écrit `playwright-report/trace/` (bundles minifiés du visualiseur de traces, plusieurs mégaoctets chacun) et `test-results/` ; un passage de couverture écrit
`coverage/lcov-report/*.js`. Les projets générés par la 1.1.0 et les versions antérieures ne les ignoraient pas : ESLint et Prettier les traitaient.

**Correction** — Les versions suivantes génèrent des projets qui les ignorent. Dans un projet plus ancien, ajoutez ces sorties à l'entrée globale `ignores` de chaque `eslint.config.mjs` :

```js
// apps/web/eslint.config.mjs
ignores: ['dist', 'node_modules', 'src/components/ui/shadcn/**', 'test-results', 'playwright-report', 'blob-report', 'playwright/.cache', 'coverage', '.nyc_output', 'dev-dist']
// apps/api/eslint.config.mjs
ignores: ['node_modules', 'dist', 'build', 'src/generated', 'coverage', 'coverage-e2e', '.nyc_output', 'test-results']
```

Ajoutez les mêmes dossiers, suivis d'un `/`, au `.prettierignore` que lit `npm run format` : celui de la racine du projet et, dans un monorepo, `apps/api/.prettierignore` et
`apps/web/.prettierignore`, car chaque application se formate depuis son propre dossier.

## `gh` n'est pas authentifié

**Symptôme**

```text
✗ gh CLI not authenticated. Run: gh auth login
```

**Cause** — L'adaptateur GitHub Projects s'appuie sur le CLI officiel pour lire et modifier le tableau.

**Correction**

```bash
gh auth login
gh auth status
```

Avec plusieurs comptes, utilisez `gh auth switch`. Les tokens sous `~/.config/gh/` ne doivent jamais être versionnés.

## SRS : `srs-cli.sh validate` retourne 5

**Symptôme**

```text
✗ Notion adapter init failed (network or auth)
exit 5
```

**Cause** — L'adaptateur Notion n'atteint pas la page configurée avec le token fourni.

**Correction**

1. Vérifiez le token dans `~/.claude/credentials/notion/<account>.env` ; il doit commencer par `secret_` et ne pas être un placeholder.
2. Partagez explicitement la page `tools.srs.rootPage.url` avec l'intégration Notion.
3. Vérifiez la sortie HTTPS vers `api.notion.com`.
4. Si les identifiants sont corrects mais la configuration de page obsolète, reconfigurez le module ou l'outil SRS par la commande correspondant à votre version du CLI ; ne modifiez pas les fichiers
   de compétence à la main.

Notion couvre la SRS v1. Il ne remplace pas l'adaptateur GitHub Projects pour le cycle complet des tickets.

## `npm run test:docker` dépasse son délai

**Symptôme**

```text
Lifecycle: new-monorepo-full
============================================================
Lifecycle deadline exceeded after 1800s
```

**Cause** — Un cycle effectue une vraie génération ou mise à jour, les installations, les builds de production, le démarrage API/Web, les parcours navigateur et les assertions PostgreSQL. Le scénario
possède un budget interne de 30 minutes ; la CI conserve 40 minutes afin de collecter le teardown et les diagnostics.

**Correction**

```bash
npm run test:docker:scenario -- new-monorepo --depth full
npm run test:docker:list -- --lane normal
```

Consultez les artefacts `lifecycle-timing-*` et les diagnostics d'échec. Les voies stables sont déclarées dans `tests/docker/ci-lanes.ts` et exécutées par `tests/docker/generate-and-build.ts`.

Un échec de teardown ou un test instable doit être signalé avec ses artefacts ; une simple relance réussie ne suffit pas à le faire disparaître du rapport.

## Un job de cycle de vie est perdu avec `The runner has received a shutdown signal`

**Symptôme** — Un job de cycle de vie `*-full` s'arrête au milieu d'une étape, le plus souvent `web E2E suite in CI mode`, sans test en échec :

```text
  > web E2E suite in CI mode
##[error]Process completed with exit code 137.
##[error]The runner has received a shutdown signal. This can happen when the runner service is stopped, or a manually started runner is canceled.
```

Le job reste ensuite en cours puis finit annulé, et aucun artefact `lifecycle-timing-*` ni diagnostic n'est envoyé.

**Cause** — Soit le runner a manqué de mémoire, soit il a été arrêté de l'extérieur. Les étapes finales n'ont pas tourné : le journal du job est la seule trace. Le cycle de vie y écrit une ligne
`[sf-memory]` toutes les 15 secondes (toutes les 5 quand la mémoire se raréfie) : mémoire disponible et swap du runner, pression mémoire, consommation et compteur `oom_kill` du conteneur, et ses plus
gros processus.

**Correction** — Lisez les dernières lignes `[sf-memory]` avant l'arrêt. Une mémoire disponible proche de zéro, un swap épuisé, une pression qui monte ou un `oom_kill` supérieur à zéro désignent la
mémoire : signalez-le avec ces lignes. Beaucoup de mémoire libre et aucune pression désignent un arrêt extérieur du runner : relancez les jobs en échec. La limite mémoire du conteneur est fixée 2 Gio
sous celle du runner : un emballement mémoire fait donc normalement échouer le cycle avec son propre rapport et ses artefacts. `tests/docker/README.md` (« Memory ») décrit ces traces.

## La CI et le poste local n'utilisent pas la même version de Node

**Symptôme** — Les tests locaux passent, mais GitHub Actions échoue sur TypeScript ou le build.

**Cause** — Les workflows fixent une version majeure via `actions/setup-node`, tandis que `.nvmrc` fixe la version de développement du dépôt. Les cycles générés peuvent aussi utiliser Node 24 alors
que les jobs du CLI utilisent Node 22.

**Correction**

1. Inspectez tous les blocs `actions/setup-node` dans `.github/workflows/`.
2. Comparez-les au `.nvmrc` du dépôt concerné et à la matrice du job.
3. Reproduisez localement avec la même version que le job en échec.
4. Mettez à jour la CI ou la configuration locale selon le contrat intentionnel ; n'alignez pas mécaniquement CLI et projets générés, qui peuvent cibler des versions différentes.

## Le drift guard échoue après une modification de compétence

**Symptôme**

```text
FAIL src/__tests__/integration/skill/<name>-drift.spec.ts
expected file content to be byte-equal
```

**Cause** — Les compétences sont dogfoodées. Leur source sous `scaffolds/skills-templates/` et leur dépôt local sous `.claude/skills/` doivent rester identiques lorsqu'ils ne sont pas reliés par un
symlink.

**Correction**

```bash
# Modifiez d'abord la source, puis synchronisez le dépôt local attendu :
cp scaffolds/skills-templates/<name>/<file> .claude/skills/<name>/<file>

npx jest src/__tests__/integration/skill/<name>-drift.spec.ts --no-coverage
```

Respectez les chemins exacts indiqués par le test : pendant la transition multi-agents, certaines sources sont également déposées sous `.agents/skills/` et protégées par le manifeste.

## Pour aller plus loin

- **Commandes** — [`sf new`](/fr/cli/sf-new), [`sf update`](/fr/cli/sf-update), [`sf workflow`](/fr/cli/sf-workflow), [`sf skill`](/fr/cli/sf-skill)
- **Workflow** — [Compétences principales](/fr/skills/core-skills)
- **SRS** — [Tutoriel SRS](/fr/srs/walkthrough)
- **Défaut non couvert** — joignez les sorties de `sf status --no-network` et `sf --version` à l'issue
