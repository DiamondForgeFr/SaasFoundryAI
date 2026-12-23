# Validation adaptée à l'impact

SaaSFoundryAI classe le changement Git avant de choisir les tests. Le même contrat portable et sans dépendance pilote les hooks locaux, le dépôt SaaSFoundryAI, les nouveaux monorepos, les dépôts
API/Web multirepo et les projets rafraîchis avec `sf update`.

L'objectif n'est pas d'affaiblir la validation. Il est de ne plus payer pour du travail sans rapport avec le changement, tout en conservant un fallback complet et conservateur.

```text
Plage Git ou index préparé
          │
          ▼
classifieur d'impact portable
          │
          ├─ documentation
          ├─ frontend
          ├─ backend
          ├─ contrats partagés
          ├─ harness / scaffold
          └─ cycle de vie
          │
          ▼
commandes locales ou étapes GitHub Actions
          │
          ▼
un contrôle obligatoire stable
```

## Ce qui s'exécute selon le changement

Le classifieur tient compte du profil du dépôt. Un chemin n'a pas le même sens dans le générateur SaaSFoundryAI, un monorepo généré, un dépôt API et un dépôt Web.

| Changement                                                              | Travail sélectionné                                                    | Travail volontairement évité                                 |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------ |
| Markdown ou `docs/` uniquement                                          | Garde-fous et contrôles de documentation                               | Build produit, tests unitaires/E2E, couverture, cycle de vie |
| Source Web générée                                                      | Contrôles frontend et cycle de vie concerné                            | Contrôles propres au backend                                 |
| Source API générée                                                      | Contrôles backend et cycle de vie concerné                             | Contrôles propres au frontend                                |
| Package partagé ou contrat API généré du monorepo                       | Suite partagée (consommateurs frontend + backend) et cycle de vie      | Aucun consommateur du contrat n'est ignoré                   |
| Contrat du harness ou du scaffold                                       | Contrôles harness/scaffold et cycle de vie si la sortie générée change | Travail propre à la documentation                            |
| Lockfile, configuration racine, workflow, classifieur ou chemin inconnu | Validation complète                                                    | Rien : l'ambiguïté élargit la validation                     |

Pour un renommage ou une copie, l'ancien et le nouveau chemin sont classés. Un déplacement API vers Web sélectionne donc les deux côtés. Les chemins dangereux, statuts Git non pris en charge, bornes
introuvables, configurations invalides et fichiers inconnus déclenchent une validation complète.

## Travail local

Le hook de pre-commit valide l'instantané préparé dans l'index Git, pas les modifications non indexées :

```bash
npm run test:staged
```

Le script fige l'arbre indexé dans un commit jetable, l'extrait dans un worktree Git temporaire et y lance les commandes retenues. Git transmet à ses hooks l'emplacement du dépôt en cours de commit
(`GIT_INDEX_FILE`, `GIT_PREFIX`, et `GIT_DIR` depuis un worktree lié) ; le script retire ces variables, celles que liste `git rev-parse --local-env-vars` hors variables de configuration, pour créer et
supprimer le worktree temporaire et pour les commandes qu'il y lance. Un commit fait depuis un worktree lié ou un sous-dossier valide donc l'instantané sans toucher à l'index du dépôt.

L'instantané reprend les dépendances installées du dépôt : le `node_modules` racine et celui qui se trouve à côté de chaque `package.json` suivi par Git. Un workspace qui fixe sa propre version d'un
outil (TypeScript, par exemple) l'utilise donc aussi dans l'instantané. Chaque `node_modules` y est reconstruit en liens vers les entrées du dépôt, sauf les liens de workspace
(`node_modules/@scope/pkg -> ../../packages/pkg`), qui mènent à la copie du paquet dans l'instantané : ce que la validation y construit est ce qu'importent les autres workspaces.

Pour les **contributeurs au dépôt SaaSFoundryAI lui-même**, cette commande utilise `.saasfoundry/validation.commit.json` : même classifieur, même isolation de l'index, mais aucune commande Docker au
commit. Les changements de documentation, frontend, backend et harness conservent leurs contrôles ciblés. Un changement limité au cycle de vie lance les gardes et tests de contrat ; ses vrais
scénarios Docker restent obligatoires avant livraison. Un changement du cœur, partagé, de la racine ou d'un fichier inconnu passe par `test:commit:scoped`, qui vérifie ce que le commit touche :
prettier et ESLint sur les fichiers indexés, `tsc --noEmit`, et les tests Jest que leurs imports atteignent (`jest --findRelatedTests`). Un changement que Jest ne peut pas suivre par les imports —
dépendances, configuration du compilateur, des tests, du lint ou du formatage, hooks, workflows, contrat de validation lui-même — remonte à `test:commit:full` (formatage, lint, build, intégrité du
package et toutes les suites Jest). Aucun des deux ne lance Docker.

Après le commit et le push, le workflow contributeur exige une validation lourde explicite pendant AI testing — toute la suite Jest, que les commits ne lancent plus, puis la voie de cycle de vie :

```bash
npm test
npm run test:pre-push
```

Quand le projet déclare un pipeline MoltenTerm (`.molten/project.json` avec au moins un job dans `ci.jobs`) et que `molten ci status` répond, la validation lourde est `molten ci run <branche>` sur le
commit poussé à la place ; la suite npm sert de repli. `sf status` signale le pipeline déclaré par une ligne `local-ci:` et se contente de lire le fichier. Consignez le commit testé et l'environnement
dans le rapport du ticket. Il ne s'agit pas d'un cache automatique de résultats : toute modification pertinente du code ou de l'environnement exige une nouvelle validation, et la CI valide la PR
indépendamment. La revue humaine et les éventuelles étapes Human testing restent inchangées. Ces contrôles de commit ciblés sont réservés aux contributeurs et ne modifient pas la politique de release
des projets générés.

**Dans les projets générés**, `npm run test:staged` lit lui aussi `.saasfoundry/validation.commit.json`. Il reprend les voies de `.saasfoundry/validation.json` à deux exceptions près : la voie de
cycle de vie lance les gardes au lieu de `test:e2e`, et la validation complète lance les gardes et les contrôles du contrat partagé. Tout changement de l'API ou du web sélectionne la voie de cycle de
vie : un hook qui lançait la suite E2E la lançait donc à presque chaque commit. La CI garde `.saasfoundry/validation.json`, où la voie de cycle de vie lance toujours `test:e2e`. En CI, Playwright sert
le build existant de l'application web (`vite preview`) et ne construit rien : la voie le construit donc d'abord. Dans un monorepo, `apps/web/turbo.json` fait dépendre la tâche `test:e2e` du web de
son propre `build` et lui transmet les variables `PLAYWRIGHT_*`, que le mode d'environnement strict de Turborepo écarterait (le `PLAYWRIGHT_BROWSERS_PATH` d'un runner, par exemple) ; la voie d'une
application web autonome lance `npm run build && npm run test:e2e` (#979). Pour qu'un build en cache ne remplace jamais des sources modifiées, la tâche `build` du web hache `$TURBO_DEFAULT$` (tout
fichier de `apps/web` que Git n'ignore pas : `index.html`, `vite.config.ts`, `pwa.config.ts`, `public/`, `src/`, les fichiers `tsconfig`) plus les fichiers `.env*` ignorés par Git que Vite charge,
écarte ce que le build ne lit jamais (`tests/`, `playwright.config.ts`, `README.md`, `AGENTS.md`) et déclare `VITE_*` comme environnement, que le mode strict retirerait sinon ; le `test:full` de
l'application web construit avant de lancer sa suite E2E (#1262). La tâche `build` de l'API, `nest build`, hache de la même façon ce qu'elle lit : `apps/api/turbo.json` liste `src/**` sans les specs
qu'exclut `tsconfig.build.json`, le schéma Prisma (`prisma/schema/**`), `prisma.config.ts`, `nest-cli.json`, les fichiers `tsconfig` et `package.json`, si bien qu'un changement de la configuration
Nest ou Prisma ne réutilise plus un `dist/` en cache et qu'éditer une spec ne reconstruit rien (#1294). Le `.prettierignore` généré exclut de `npm run format:check` les fichiers que SaaSFoundryAI
écrit et rafraîchit à chaque `sf update` (`.saasfoundry*`, `scripts/saasfoundry/`, `.claude/`, instructions des agents, workflow de validation) ainsi que les artefacts générés : les formater
transformerait la mise à jour suivante en conflits. Il exclut aussi ce qu'écrivent les outils de test et de build (`test-results/`, `playwright-report/`, `blob-report/`, `coverage/`, `coverage-e2e/`,
`.nyc_output/`, `dev-dist/`), que les configurations ESLint générées ignorent également : un rapport Playwright contient des mégaoctets de scripts minifiés.

Inspectez une plage sans exécuter les commandes :

```bash
npm run test:impact -- \
  --base origin/develop \
  --head HEAD \
  --range-mode three-dot \
  --dry-run
```

Forcez la commande de niveau release :

```bash
npm run test:impact -- --base HEAD --head HEAD --full
```

Chaque projet stocke sa table de commandes dans `.saasfoundry/validation.json`. Les commandes sont des tableaux d'arguments, pas des chaînes shell fournies par les fichiers modifiés. Dans un projet
généré, les scripts portables résident sous `scripts/saasfoundry/` ; le classifieur et le runner sont copiés octet pour octet depuis l'implémentation canonique.

## Politique GitHub Actions

Les filtres de chemins ne décident pas si le workflow existe. Le classifieur s'exécute toujours, puis seules les étapes sélectionnées démarrent.

| Événement                                      | Plage et politique                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Pull request draft                             | La classification reste visible ; les validations coûteuses sont différées                |
| Pull request prête                             | Diff trois points depuis la base ; sélectif sauf si la cible de release impose le complet |
| Merge queue                                    | Plage deux points du merge group ; même contrat que la PR                                 |
| Push ordinaire sur la branche de travail       | Plage deux points ; sélectif                                                              |
| Branche principale/release, tag `v*` ou `rc-*` | Validation complète forcée                                                                |
| Exécution planifiée ou manuelle                | Validation complète forcée                                                                |
| Classifieur absent de la base de confiance     | Fallback complet de bootstrap                                                             |

Le workflow s'exécute sur un push, une pull request et un merge group vers la branche de travail, la branche principale et chaque ligne : `rc-*`, `milestone/**` et `stream/**`, dérivés de
`workflow.branchNaming`. Une pull request vers une ligne est une pull request prête comme les autres : sélective, avec un diff trois points depuis sa base, de sorte que les checks exigés par le projet
sont rapportés dessus.

**L'endroit où le workflow lance les vérifications suit le placement.** Un projet qui n'a pas choisi où tournent ses vérifications reçoit le workflow ci-dessus, sur des runners hébergés par GitHub.
`sf ci generate` écrit le workflow d'un projet qui a choisi (`ci.placement`, voir [`sf ci`](/fr/cli/sf-ci#definitions)) : la validation placée sur cet ordinateur ou sur une machine qu'un exécuteur
pilote est remplacée par un job qui attend les statuts de commit de la CI locale, et la validation placée sur un runner auto-hébergé y tourne. La classification, la merge queue, un run manuel et toute
PR qui n'est pas une branche du dépôt restent sur des runners hébergés par GitHub.

**Une machine prêtée dit oui avant le démarrage d'un job lourd.** Quand la machine enregistre une fenêtre, une charge par cœur ou une limite de disque, le workflow reçoit un job,
`CI / Commitment gate`, qui tourne sur la machine et lit son horloge (ou le fuseau horaire enregistré), sa charge et le dossier de travail de son runner. Les jobs lourds l'attendent. Quand il refuse,
la PR est **bloquée et se lit comme une action requise, jamais comme un succès** : les jobs lourds sont sautés, `CI / Validation result` et `CI / Required gate` échouent, et une vérification nommée
`CI / Commitment` est publiée avec la conclusion `action_required`, la machine, la raison, la prochaine ouverture de la fenêtre et quoi faire (relancer les jobs en échec une fois qu'elle s'ouvre). Un
vrai échec des tests reste un échec. Seule `CI / Required gate` est exigée : un job lourd qu'un engagement retient est sauté, et GitHub compte une vérification exigée sautée comme un succès. Le
détail, les champs de la vérification, la permission qu'elle demande (`checks: write`, sur un seul job) et les limites (le fichier de workflow est du code de PR, et un conteneur échappe au cgroup du
runner) sont dans [`sf ci`](/fr/cli/sf-ci#l-engagement-d-une-machine-pretee) ; `sf ci generate` avertit d'un job lourd qui est une vérification exigée.

Pour les pull requests et les merge groups, GitHub Actions charge le classifieur depuis le commit de base de confiance. Une PR ne peut donc pas affaiblir ses propres règles afin d'éviter des tests. Le
premier déploiement dans un dépôt qui ne possède pas encore le classifieur exécute volontairement le plan complet.

Le fichier de workflow reste toutefois du code de la pull request. Protégez `.github/workflows/`, les scripts de validation canoniques et `CODEOWNERS` par une revue obligatoire des Code Owners avec
invalidation des approbations obsolètes, ou imposez le contrôle via un workflow obligatoire au niveau de l'organisation et stocké hors du dépôt. SaaSFoundryAI dépose les règles de propriété pour son
propre dépôt, mais les paramètres GitHub restent la frontière d'application. Ne remplacez pas ce mécanisme par `pull_request_target` si du code de la pull request est exécuté.

La protection de branche vise un contrôle stable : **`CI / Required gate`**. Il vérifie la version du contrat, les sorties booléennes et la concordance entre le plan demandé et le résultat du job. Un
job sélectionné absent ou en échec fait échouer ce contrôle.

Le contrôle obligatoire démarre sans dépendances et reste en attente pendant que `CI / Validation result` vérifie le plan du run courant. Il lit uniquement les jobs de la tentative courante : le
succès d'un ancien run draft ne peut pas autoriser une PR nouvellement promue. Un verdict annulé, ignoré, ambigu, indisponible ou expiré ne devient jamais un succès. Si seul le job de suivi est
relancé sans son verdict, relancez le workflow complet. L'attente est bornée à 80 minutes (budget du job : 90 minutes) ; les pipelines personnalisés plus longs doivent adapter cette borne. Le contrôle
n'a besoin que de `actions: read` et ne récupère aucun code du dépôt.

Une erreur transitoire de l'API GitHub ne fait pas échouer le contrôle. Une lecture qui échoue avec une 5xx (502, 503, 504) ou une erreur réseau est tentée jusqu'à cinq fois, avec 5, 10, 20 puis 40
secondes d'attente entre les essais, et chaque nouvel essai est journalisé comme un avertissement avec sa cause. Le contrôle échoue quand l'erreur persiste après le dernier essai, avec son code de
statut dans le journal, et immédiatement sur une 4xx (403, 404) : une requête refusée n'est pas rejouée. Le script porte cette politique, donc l'entrée `retries` de `actions/github-script` reste
désactivée.

## Comment les économies sont prouvées

Les tests du dépôt vérifient la sélection elle-même, pas un pourcentage marketing :

- un changement de documentation désactive frontend, backend, couverture et cycle de vie ;
- un fichier de documentation indexé exclut une modification source non indexée ;
- les changements API, Web et partagés se propagent à leurs vrais consommateurs sans rejouer des wrappers équivalents ;
- une modification racine ou de workflow sélectionne la commande complète ;
- les projets monorepo et multirepo reçoivent des classifieurs identiques ;
- le cycle de la version précédente prouve que `sf update` dépose les deux profils multirepo et reste idempotent.

Le gain de temps dépend du cache, de la taille du projet et des chemins modifiés. Mesurez-le avec les durées GitHub Actions et les artefacts de timing Docker. La garantie déterministe est plus précise
: si une voie n'est pas sélectionnée, sa commande ne démarre pas.

## Quand forcer la validation complète

Exécutez le plan complet avant une release, après une modification du classifieur ou du workflow, lorsqu'une migration externe change les hypothèses, ou si le plan sélectionné ne correspond pas au
risque perçu.

```bash
npm run test:full
```

La validation adaptée à l'impact optimise le feedback ordinaire. Elle ne remplace ni les preuves d'AI testing, ni le Human testing d'une fonctionnalité visible, ni la revue de code, ni la matrice
finale de release.

## Voir aussi

- [Développement](/fr/contributing/development)
- [Livrer votre premier ticket](/fr/getting-started/shipping-first-ticket)
- [Monorepo ou multirepo](/fr/guide/monorepo-vs-multirepo)
- [Workflow de livraison](/fr/workflow/introduction)
