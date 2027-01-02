# Développement

Ce guide explique comment contribuer au CLI SaaSFoundryAI : préparer le dépôt, exécuter la matrice de tests et respecter les conventions vérifiées par Husky.

Si vous souhaitez seulement utiliser le CLI dans un projet généré, consultez le [démarrage rapide](/fr/getting-started/quick-start). Cette page concerne le **moteur de scaffolding** : templates,
installateurs et migrations.

## Prérequis

- **Node.js** — exécutez `nvm use` : le `.nvmrc` du dépôt fixe actuellement `22.15.0`. `package.json` accepte Node `>=22.0.0` et npm `>=10.0.0`.
- **Docker avec Compose** — nécessaire à la base de développement et aux cycles E2E réels dans `tests/docker/`.
- **Réseau Docker** — créez-le une fois avec `docker network create saasfoundry-network`.
- **GitHub CLI (`gh`)** — nécessaire à `workflow-cli.sh` et `github-projects-cli.sh`; authentifiez-vous avec `gh auth login`.

Les applications générées suivent leur propre `.nvmrc` et ciblent actuellement Node `24.19.0`. Ne supposez pas que la version du CLI et celle du produit généré sont identiques.

La résolution des voies de cycle de vie utilise le runtime TypeScript du dépôt et n'ajoute pas de dépendance séparée à `jq`.

Les CLI du workflow et du tableau sont du bash sur **`jq`**, et leurs specs lancent le `jq` de votre PATH : 1.7.1 sur macOS (`/usr/bin/jq`), 1.8.1 sur l'`ubuntu-latest` de GitHub. Les deux divergent
sur certains filtres (depuis jq 1.8, `null | rtrimstr(...)` est une erreur, #1305) : `npm run test:jq-compat` relance donc ces specs sous la version que GitHub embarque. Il télécharge ce jq une fois,
vérifie son SHA-256 et le garde dans `node_modules/.cache/` : rien à installer. La CI locale l'exécute comme job `jq-compat` ; hors ligne, faites pointer `SF_JQ_COMPAT_BIN` vers un jq de la version
épinglée. Le job unit de GitHub avertit quand le jq du runner n'est plus celui épinglé : alignez alors `JQ_PIN` dans `scripts/jq-compat.ts`, sommes de contrôle comprises (#1308).

## Structure du dépôt

Le fichier [`AGENTS.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/AGENTS.md), lu par tous les agents de code dont Claude Code, expose les règles opérationnelles. Les principaux
répertoires sont :

| Chemin                        | Rôle                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------- |
| `src/commands/`               | Points d'entrée Commander : `new`, `update`, `workflow`, `srs`, `status`, etc.     |
| `src/builders/`               | Construction des topologies, de la base et des services                            |
| `src/installers/`             | Installateurs réutilisables pour email, storage, analytics, SRS et harness         |
| `src/migrations/`             | Registres des migrations du manifeste et des modules                               |
| `scaffolds/blueprints/`       | Templates de base `api/`, `web/`, `db/`, `s3/`                                     |
| `scaffolds/overlays/`         | Variantes monorepo/multirepo et overlays de modules                                |
| `scaffolds/skills-templates/` | Sources des compétences déposées dans les projets                                  |
| `tests/docker/`               | Cycles réels navigateur → API → PostgreSQL pour génération et mise à jour          |
| `tests/skill-check/`          | Le contrôle des compétences : registre de règles, plafonds d'octets, rejeu d'agent |
| `.claude/skills/`             | Copies locales dogfoodées : les fichiers que le drift guard liste sont identiques  |
| `.agents/skills/`             | Surface partagée entre agents pendant la phase de compatibilité                    |
| `.claude/docs/`               | Références internes sur les modules, les compétences et les migrations             |

Avant de modifier ces zones, lisez :

- `.claude/docs/architecture-modules.md` ;
- `.claude/docs/architecture-skills.md` (il s'ouvre sur le standard d'écriture des documents destinés aux agents) ;
- `.claude/docs/migration-framework.md`.

La fixture immuable de la version précédente possède son runbook dans
[`tests/docker/fixtures/previous-release/1.0.0-beta/README.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/tests/docker/fixtures/previous-release/1.0.0-beta/README.md).

## Installation locale

```bash
git clone https://github.com/DiamondForgeFr/SaasFoundryAI.git
cd SaasFoundryAI

nvm use
npm install
npm run build
npm run dev
```

Pour tester le checkout dans un vrai projet :

```bash
npm link
cd /tmp
sf new --project-name local-test --structure monorepo
```

`npm unlink -g saasfoundryai-cli` retire le lien global et restaure l'installation précédente.

## Build, tests, formatage et lint

| Commande                                              | Effet                                                                | Quand l'utiliser                                 |
| ----------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------ |
| `npm run build`                                       | Compile TypeScript dans `dist/`                                      | Avant publication ou exécution autonome          |
| `npm run dev`                                         | Compilation incrémentale `tsc -w`                                    | Pendant le développement                         |
| `npm run format`                                      | Applique Prettier aux sources et à la documentation                  | Avant d'indexer une modification de formatage    |
| `npm run format:check`                                | Vérifie Prettier sans modifier les fichiers                          | Validation de formatage en lecture seule         |
| `npm run lint`                                        | ESLint avec `eslint.config.mjs`                                      | Avant commit                                     |
| `npm test`                                            | Projets Jest unit, integration, e2e et smoke                         | Pendant l'itération                              |
| `npm run test:unit`                                   | Tests unitaires                                                      | Feedback rapide                                  |
| `npm run test:integration`                            | Builders, scaffolds et installateurs                                 | Après modification de génération                 |
| `npm run test:e2e`                                    | Surface des commandes CLI                                            | Après modification du câblage CLI                |
| `npm run skill:check`                                 | Registre de règles, liens et plafonds d'octets des compétences       | Après modification d'une compétence              |
| `npm run test:staged`                                 | Classe l'index Git et exécute uniquement les voies nécessaires       | Contrôle déclenché par le hook de commit         |
| `npm run test:impact -- --base <ref> --head <ref>`    | Classe une plage Git et exécute les voies configurées                | Validation locale ciblée ou équivalente à la CI  |
| `npm run test:pre-commit`                             | Alias de compatibilité vers `test:staged`                            | Outillage local existant                         |
| `npm run test:pre-push`                               | Voie normale : monorepo full, multirepo full, update précédent smoke | Explicitement pendant `AI testing`               |
| `npm run test:full`                                   | Format, lint, build, package, Jest et matrice Docker complète        | Release, classifieur ou validation approfondie   |
| `npm run test:docker:full`                            | Voie exhaustive génération + update, deux topologies                 | Release, planification ou validation approfondie |
| `npm run test:docker:list -- --lane normal`           | Liste scénarios, profondeur navigateur et budget                     | Inspection du contrat CI                         |
| `npm run test:docker:scenario -- <name> --depth full` | Exécute un seul cycle avec l'image partagée                          | Reproduction ciblée                              |

La durée dépend de la machine et du cache ; fiez-vous aux artefacts de timing plutôt qu'à une estimation figée dans la documentation.

Le classifieur élargit vers le plan complet en cas de lockfile, de configuration racine, de changement du workflow ou du classifieur, de chemin inconnu ou de plage Git invalide. Consultez
[Validation adaptée à l'impact](/fr/guide/impact-aware-validation) pour la matrice et les commandes d'inspection.

### Une exécution des tests laisse le dépôt intact

Chaque fichier de spec démarre dans un répertoire de travail propre à l'exécution, jamais dans le dépôt, et une spec n'écrit que dans un répertoire temporaire qu'elle crée. Une exécution Jest qui
modifie un fichier suivi du dépôt d'où elle est lancée échoue après son résumé et nomme chaque fichier. La cause habituelle est une spec qui se place dans un projet temporaire avec `process.chdir` et
dépasse son délai : son `afterEach` revient au répertoire de départ alors que la commande qu'elle a lancée écrit encore. Examinez la modification avec `git diff`, annulez-la avec `git restore`, puis
donnez à la spec des chemins absolus ou un délai plus large. Un fichier que vous modifiez vous-même pendant l'exécution est signalé aussi : relancez la suite
([#1382](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1382)).

### Une spec ne dépend pas de la machine

Une spec qui échoue puis réussit sur le même commit cache un vrai défaut derrière une relance. Quatre règles évitent ses causes habituelles
([#1655](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1655)) :

- **Ports** : écoutez sur le port 0 et lisez le port donné par le système dans `server.address()`. `npm run check:spec-ports` refuse un numéro de port passé à `listen` ; il tourne à chaque commit et
  sur GitHub, dans `npm run test:impact-contract`.
- **Signaux et touches** : envoyez-les sur l'événement qu'ils doivent interrompre, jamais après un délai ni sur une ligne affichée avant cet événement. Quand la commande n'affiche rien à ce moment-là,
  faites écrire un fichier par son double de test et attendez ce fichier : `file:<chemin>` dans `src/__tests__/helpers/pty-session.py`, `blockUntilFile` dans `src/__tests__/helpers/machine-time.ts`.
- **Temps** : ne comparez pas une durée de l'horloge à une limite qui suppose une machine rapide. Vérifiez ce qui s'est passé (aucune attente demandée, le résultat n'est pas un dépassement) avec
  `delaysOf`, ou mesurez le temps processeur avec `cpuMs`. Attendez la fin d'un processus avec `untilGone`, pas avec une pause fixe.
- **Boucles** : un test par cas plutôt qu'un test qui lance un script des dizaines de fois sous une seule limite. `eachJqCall` le fait pour chaque appel de jq d'un script.

N'augmentez pas une limite et ne relancez pas un test pour faire taire un échec : trouvez la cause. Sur GitHub, quand un test échoue puis réussit à la relance des jobs en échec de la même exécution,
le résumé du job et un avertissement le nomment : ouvrez un ticket pour lui. Une nouvelle exécution du même commit n'est pas comparée à la précédente.

Les jobs Unit, Integration et E2E de GitHub mesurent aussi la couverture de ce qu'ils lancent et l'envoient à Codecov, chacun sous son flag ; le job Integration lance la suite smoke.

## Commits conventionnels

Chaque commit suit :

```text
<type>(#<ticket>): <description>
```

- `type` : `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `ci`, `build` ou `revert` ;
- le numéro de ticket est obligatoire ;
- l'en-tête est limité à 100 caractères.

Exemples :

```text
feat(#317): calibrate SRS intent detector
fix(#292): normalize color rejection case
docs(#388): enforce migration framework on breaking changes
```

N'utilisez pas `#000` comme échappatoire. Même la maintenance du dépôt doit être rattachée à un ticket réel lorsque le workflow l'exige.

## Hooks Husky

| Hook         | Exécution                                                  |
| ------------ | ---------------------------------------------------------- |
| `commit-msg` | vérification du format par commitlint                      |
| `pre-commit` | `npm run test:staged`, en lecture seule                    |
| `pre-push`   | validations RC/tag et WIP ; aucun cycle Docker automatique |

Le hook de pre-commit ne réécrit jamais les fichiers. Si `format:check` échoue, exécutez `npm run format`, inspectez et indexez le résultat, puis relancez le commit.

Les branches et tags RC, les cibles de release protégées, les exécutions planifiées et les lancements manuels utilisent la voie exhaustive. Les pushes ordinaires et les PR prêtes classent leur plage
Git et ne démarrent que les voies sélectionnées. La validation de cycle de vie exigée par le ticket reste exécutée et documentée pendant `AI testing`.

Ce dépôt utilise le workflow Solo, qui n'a pas de `Human testing` : à la fin d'`AI testing`, une fois le rapport de test publié et les statuts de CI locale requis au vert sur la tête de la PR, la
session lance `workflow-cli.sh ready-pr <ticket>` (un agent délégué s'arrête avant), ce qui déclenche la CI complète. Le développeur relit ensuite la PR et la fusionne. `draft-pr <ticket>` remet la PR
en brouillon et annule les exécutions de CI devenues obsolètes.

## Framework de migration — obligatoire

Tout changement cassant doit passer par le framework de migration. Les shims dans `sf update`, les mutations ponctuelles de types et les corrections manuelles du manifeste réintroduisent la dérive que
ce système évite.

### Forme du manifeste

Un renommage, une suppression ou une restructuration de `SaaSFoundryManifest` exige :

1. une migration numérotée dans `src/migrations/manifest/NNN-<name>.ts` ;
2. son enregistrement dans `src/migrations/manifest/index.ts` ;
3. la mise à jour du schéma JSON ;
4. une paire de fixtures golden dans `src/__tests__/unit/migrations/fixtures/NNN-<name>/`.

Ne modifiez jamais le manifeste directement dans une commande et n'incrémentez pas `manifestVersion` sans migration enregistrée.

### Ensemble de fichiers d'un module

Un renommage de fichier, une séparation de service ou une nouvelle variable obligatoire exige une hausse de `currentVersion` dans l'installateur et une `ModuleMigration`. Utilisez `writeMigratedFile`
pour que les fichiers personnalisés produisent un sidecar `.saasfoundry.new`.

Lisez [le playbook de migration](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/migration-framework.md) avant toute modification de `src/types.ts`, du schéma, des templates
déposés ou de `src/migrations/`.

## Workflow du dépôt — ne jamais contourner les statuts

Ce dépôt utilise le preset Solo (`workflow.template` dans `.saasfoundry.json`) :

```text
Backlog → In progress → AI testing → In review → Done
```

- Il n'y a ni `Ready` ni `Human testing` : le développeur travaille seul, et la revue de la pull request (`In review`) est la validation humaine. `AI testing → In review` n'exige aucun label
  `nature:*`.
- Lisez le document du statut courant avant une transition.
- Utilisez `.claude/skills/sf-workflow/workflow-cli.sh` ; ne déplacez pas une carte manuellement.
- Les enfants sont des sous-issues GitHub natives, pas des cases Markdown.
- Un enfant normal possède sa branche et sa PR.
- Un enfant `nature:bundled-pr` fournit un commit atomique à la branche de livraison du parent et n'a pas de PR séparée.
- `In review` signifie revue de la pull request, prête et avec CI complète : c'est là que le développeur valide, y compris à la main si nécessaire.

Les projets générés peuvent choisir le preset d'équipe à sept statuts, le preset Solo à cinq statuts ou un workflow personnalisé. Les agents doivent lire `workflow.statuses` dans le manifeste au lieu
de généraliser le preset de ce dépôt.

Référence : [`sf-workflow/SKILL.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/skills/sf-workflow/SKILL.md).

## Ajouter un module ou une compétence

### Module

Lisez [l'architecture des modules](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-modules.md). Traitez les marqueurs du blueprint, les overlays,
`currentVersion`, les migrations, le manifeste et les signaux de cycle Docker.

### Compétence

Lisez [l'architecture des compétences](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-skills.md). Modifiez la source sous `scaffolds/skills-templates/`,
synchronisez les fichiers que le drift guard apparie avec leur copie `.claude/skills/<nom>/` et vérifiez le drift guard.

### Écrire pour les agents

Le même document s'ouvre sur le [standard d'écriture](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-skills.md#writing-standard-for-agent-facing-documents) que
suivent toutes les compétences, tous les documents de statut et toutes les instructions générées : trois niveaux, des pointeurs qui commencent par leur déclencheur, une source de vérité par règle, des
tailles en octets. Une modification de l'un d'eux met à jour son registre de règles et passe `npm run skill:check` ; le rejeu d'agent en lecture seule, qui compare le comportement d'un agent avant et
après, est décrit dans [`tests/skill-check/README.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/tests/skill-check/README.md).

### Lockfiles des scaffolds

`sf new` installe chaque projet généré à partir d'un lockfile livré dans `scaffolds/overlays/` : `multirepo/api/` et `multirepo/web/` pour un multirepo, `monorepo/root/package-lock.json` pour un
monorepo. Une modification qui déplace une dépendance dans un `package.json` de template rafraîchit le lock correspondant dans le même commit, sous Node 24.19.0 et npm 11 (l'environnement des projets
générés) :

- **multirepo** : dans le répertoire de l'overlay, `npm install --package-lock-only`, puis `npm ci --dry-run` ;
- **monorepo** : `npm run locks:monorepo`. Ses workspaces sont répartis sur trois overlays et nommés avec `{{PROJECT_NAME}}` : le script rend un monorepo avec tous les modules qui ajoutent une
  dépendance, y résout le lock et le réécrit. `-- --update <paquet>...` est la mise à jour ciblée d'un avis de sécurité, `-- --regenerate` la résolution complète d'un ticket de montée de dépendances.

`src/__tests__/unit/scaffold-lockfiles.spec.ts` et `src/__tests__/integration/builders/monorepo-lockfile.spec.ts` échouent quand un lock ne correspond plus aux `package.json` générés. Les versions
épinglées, les overrides et les planchers de sécurité sont décrits dans
[`.claude/docs/embedded-dependencies.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/embedded-dependencies.md).

## Publier une release

Les releases partent de `master`. Les hooks RC valident l'état mais ne créent ni commit ni tag :

1. Depuis `develop`, créez `rc-X.Y.Z`. Passez le ticket de release en **In progress** à ce moment, en **AI testing** une fois la branche poussée et en **In review** une fois sa PR prête, le tout avant
   que la fusion ne supprime la branche (voir [Un ticket de release](/fr/workflow/github-integration#un-ticket-de-release)).
2. Avant le premier push, exécutez `npm version X.Y.Z --no-git-tag-version`, mettez à jour le changelog et committez avec le ticket de release.
3. Poussez la branche RC et ouvrez sa PR vers `master`. La version doit être `X.Y.Z` (une release candidate `X.Y.Z-N` se coupe sur la même branche, voir [Release candidates](#release-candidates)), et
   la matrice Docker complète doit réussir.
4. Fusionnez avec un merge commit, synchronisez `master`, vérifiez le commit et le contenu du package, puis créez le tag annoté `vX.Y.Z`.
5. Pousser le tag lance **Publish stable package** (`.github/workflows/publish-stable.yml`) :

   - le workflow attend l'exécution Tests du tag (le parcours exhaustif) et s'arrête si elle échoue ;
   - il demande ensuite le déploiement `npm-production` ; approuvez-le depuis la page de l'exécution ;
   - il lit le canal dans le tag seul : `vX.Y.Z` publie sous `latest`, `vX.Y.Z-N` sous `next`, et tout autre tag est refusé ;
   - il vérifie le tag, que le commit tagué est sur la branche de release (pour une candidate : sur son `rc-X.Y.Z`), la version, l'absence de cette version sur npm, la section du changelog et le
     contenu du paquet ;
   - il exécute `npm publish --provenance --access public` sous ce dist-tag, puis crée la GitHub Release à partir de la section `## [X.Y.Z]` de `docs/changelog.md`.

   Une exécution en échec se relance avec `gh workflow run publish-stable.yml --ref vX.Y.Z -f tag=vX.Y.Z`.

6. Resynchronisez le commit de release vers `develop` par une PR `master` → `develop`, fusionnée avec `gh pr merge <N> --merge` : nommez la méthode, car le bouton GitHub garde la dernière utilisée, et
   un rebase ou un squash ne fusionne rien ici. Passez ensuite le ticket de release en **Done**, et vérifiez une installation globale propre.

npm authentifie le workflow par la [publication de confiance](https://docs.npmjs.com/trusted-publishers) : OIDC de GitHub Actions, avec provenance. Aucun token n'est stocké ni renouvelé. Configuration
unique sur npmjs.com, à faire une fois pour le paquet :

- Ouvrez le paquet, puis **Settings**, puis **Trusted publishing**, et choisissez **GitHub Actions**. Renseignez :
  - l'organisation `DiamondForgeFr` ;
  - le dépôt `SaasFoundryAI` ;
  - le workflow `publish-stable.yml` ;
  - l'environnement `npm-production`.
- Sous **Publishing access**, choisissez **Require two-factor authentication and disallow tokens**.

L'environnement `npm-production` exige la validation d'un mainteneur et ne déploie que depuis les tags `v*`, ce qui couvre `vX.Y.Z-N`. Deux règles pour le tag que vous poussez : un tag **public**
`vX.Y.Z` se pose sur le merge commit de `master`, jamais avant la fusion de la PR RC ; un tag de **candidate** `vX.Y.Z-N` se pose sur sa branche `rc-X.Y.Z`, jamais ailleurs.

La v1 possède un historique `master` divergent. Sa branche RC doit d'abord enregistrer cet historique avec `git merge -s ours --no-ff origin/master`, selon le ticket de release #488. N'utilisez pas
`-X ours`, qui peut conserver des fichiers obsolètes non conflictuels.

Les objectifs d'acceptation sont dans [`.claude/docs/release-objectives.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/release-objectives.md).

### Release candidates

Une release candidate est publiée sur npm sous le dist-tag `next`, pour qu'un projet puisse passer dessus par le chemin de mise à jour habituel (voir
[Suivre les release candidates](/fr/guide/updating-projects#suivre-les-release-candidates-le-canal-next)) avant la release publique. `latest` ne bouge jamais. La première candidate de la ligne 1.6.0
est `v1.6.0-1`.

1. Sur `rc-X.Y.Z`, écrivez la version `X.Y.Z-N` (`N` compte à partir de 1, sans zéro initial : `npm version X.Y.Z-1 --no-git-tag-version`) et la section `## [X.Y.Z-N]` des deux changelogs, puis
   committez-les. Le hook pre-push accepte `X.Y.Z-N` sur `rc-X.Y.Z`, en plus de `X.Y.Z`, et refuse une version dont le tag existe déjà : incrémentez `N` à chaque nouvelle candidate.
2. Poussez la branche, puis créez et poussez dessus le tag annoté `vX.Y.Z-N`. Les étapes de release de `.molten/project.json` font les deux.
3. Le tag lance le même workflow **Publish stable package**, avec la même attente de l'exécution Tests du tag, la même approbation `npm-production` et la même provenance. Il publie sous `next`, puis
   crée une prerelease GitHub qui n'est pas la dernière release.
4. Vérifiez avec `npm run publish:check` : `next` nomme la candidate et `latest` n'a pas bougé.

Trois couches gardent une candidate hors de `latest` : le workflow déduit le dist-tag du tag seul, sans entrée pour le choisir ; le garde-fou `prepublishOnly` refuse une version prerelease sous tout
dist-tag autre que `next`, et une version publique sous tout autre que `latest` ; et le commit tagué doit être sur `origin/rc-X.Y.Z` (un tag public : sur la branche de release). La relance d'une
exécution en échec est la même commande que ci-dessus avec le tag de la candidate, et seulement tant que `rc-X.Y.Z` existe encore sur `origin` : une fois la branche fusionnée et supprimée, publiez la
candidate suivante.

L'entrée de publication de confiance reste liée à `publish-stable.yml` : un seul workflow sert les deux canaux et aucune seconde entrée n'est nécessaire. Une candidate n'est pas soumise à la
[porte de la milestone](/fr/guide/workflow-system#la-porte-de-la-milestone), qui garde la PR de release, donc la release publique seulement. Après la release publique, `next` reste sur la dernière
candidate : `npm dist-tag` ne peut pas tourner depuis le workflow sans token stocké, et `sf status` indique à un projet qui suit `next` que la release publique est sortie.

## Signaler un défaut ou proposer une fonctionnalité

- **Défaut** : fournissez une reproduction minimale ; le triage ajoutera la complexité appropriée.
- **Fonctionnalité** : commencez par le résultat visible pour l'utilisateur, puis décrivez l'implémentation envisagée.
- **Sécurité** : ne publiez pas d'issue. Utilisez l'adresse du mainteneur indiquée dans `package.json`.

## Synchroniser « Ready for review » avec GitHub Projects

Le bouton **Ready for review** déclenche `.github/workflows/pr-review-sync.yml`. Le workflow inspecte la PR et son ticket lié, puis utilise le CLI protégé pour passer le ticket en `In review`. Cliqué
trop tôt — ticket encore en `AI testing` sur un workflow qui exige `Human testing`, ou pas encore en test —, le job ne déplace rien et réussit avec une notice qui indique l'étape suivante ; il
n'échoue que si l'événement, le lien vers le ticket ou les labels du ticket sont incorrects. Une PR dont la branche source ne désigne aucun ticket selon `workflow.branchNaming` (par exemple
`chore/sync-back-v1.1.0`, la synchronisation post-release vers develop) n'a rien à synchroniser : le job réussit avec une notice et ne déplace rien. Une branche de release (`rc-*`) reste synchronisée
lorsqu'elle cible la branche de release, et une branche de ticket échoue toujours sans sa ligne `Resolves #N`. Une PR qui ne livre qu'une partie d'un ticket qui reste ouvert écrit `Part of #N` à la
place, avec le ticket de sa branche : le job réussit avec une notice, au clic comme à la fusion, et le ticket ne bouge pas.

Configurez le secret Actions `SF_PROJECTS_TOKEN` avec l'accès au dépôt et l'écriture sur le Project de l'organisation. Le token Actions par défaut n'accède pas à Projects.

Le listener doit être fusionné sur la branche par défaut. Il s'exécute sur `pull_request`, et non sur `pull_request_target` : depuis le 2 décembre 2026, GitHub bloque `pull_request_target` dans les
dépôts publics sauf si une politique Actions l'autorise, et chaque exécution de l'ancien listener échouait au démarrage ([#1409](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1409)). Il
exécute le workflow et le CLI de la branche de PR fusionnée dans sa cible (après la fusion, le commit reçu par la cible), uniquement pour les branches de ce dépôt : l'accès en écriture au dépôt est la
frontière de confiance, et aucune politique Actions n'est nécessaire. Une PR en conflit ne déclenche aucun listener tant que le conflit n'est pas résolu. Il exige que le lien de fermeture natif
corresponde au numéro présent dans la branche et conserve tous les garde-fous. Après une erreur de secret ou de liaison, corrigez puis relancez. Utilisez le CLI manuellement pour les forks ; les PR de
Dependabot sont ignorées, car elles ne reçoivent pas `SF_PROJECTS_TOKEN` et ne désignent aucun ticket. `sf update` passe sur `pull_request` un listener resté tel qu'une version précédente l'a déposé,
et propose le nouveau à côté d'un listener modifié, sous le nom `pr-review-sync.yml.saasfoundry.new`.

## Voir aussi

- [`AGENTS.md`](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/AGENTS.md)
- [Compétences principales](/fr/skills/core-skills)
- [Système de modules](/fr/guide/module-system)
- [Banc de rejeu des modèles](/fr/contributing/model-bench) : l'outil de mainteneur qui mesure les modèles sur de vrais tickets corrigés de ce dépôt (`npm run bench`)
- [Architecture des modules](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-modules.md)
- [Architecture des compétences](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/architecture-skills.md) et standard d'écriture des documents destinés aux agents
- [Framework de migration](https://github.com/DiamondForgeFr/SaasFoundryAI/blob/develop/.claude/docs/migration-framework.md)
