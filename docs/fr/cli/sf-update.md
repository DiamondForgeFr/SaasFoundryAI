# sf update

Faites évoluer un projet géré sans perdre vos changements. `sf update` est la commande de cycle de vie d'un projet SaaSFoundryAI existant. Elle découvre le projet grâce à `.saasfoundry.json`, migre
les métadonnées et modules gérés si nécessaire, compare les nouveaux templates à vos fichiers et peut ajouter des capacités écartées lors de la création.

```bash
sf update [options]
```

::: tip Prévisualiser d'abord

Utilisez `sf update --dry-run --json` avant une mise à jour automatisée ou importante. La prévisualisation n'écrit aucun fichier et ne lance aucun installateur ; son rapport versionné indique toujours
`"mutated": false`.

:::

## Le cycle de mise à jour

| Étape                      | Ce que fait `sf update`                                                                                                             | Limite de sécurité                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **1. Découvrir**           | Lit le manifeste racine et classe le stack, le harness, la topologie, les modules et leurs versions.                                | Un manifeste absent ou incohérent arrête la mise à jour normale.         |
| **2. Récupérer et migrer** | Récupère une transition technique interrompue, puis exécute les migrations de manifeste et de modules lors d'une vraie application. | Une version n'avance qu'après la réussite de sa migration.               |
| **3. Planifier**           | Régénère le template sélectionné à l'écart et calcule les ajouts de modules ou la transition de profil.                             | Le dry-run isole la génération et les effets fournisseurs.               |
| **4. Comparer**            | Compare la base enregistrée, les octets actuels et le nouveau template.                                                             | Vos modifications deviennent des conflits explicites.                    |
| **5. Appliquer**           | Écrit les ajouts et changements sûrs, puis suit la stratégie de conflit choisie.                                                    | Par défaut, un fichier divergent n'est pas écrasé : un sidecar est créé. |
| **6. Enregistrer**         | Persiste les capacités, versions de modules, ports, propriétés et nouvelles bases.                                                  | La prochaine exécution repart du dernier état terminé.                   |

Lancez la commande depuis le dossier qui possède le `.saasfoundry.json` concerné. Pour une transition de profil multirepo, il s'agit du coordinateur racine, pas d'une projection API ou web.

## Le manifeste est le contrat partagé

`.saasfoundry.json` relie trois dimensions :

- **Reproduction par le CLI :** topologie, ports, modules, fournisseurs et choix de génération décrivent le projet.
- **Propriété sûre :** `fileHashes` enregistre le contenu géré en dernier par SaaSFoundry ; `unmanagedPaths` conserve les chemins adoptés ou utilisateur hors de cette frontière.
- **Harness de développement :** workflow, agents, outils et configuration SRS indiquent aux hôtes de code les règles et intégrations actives.

Versionnez le manifeste avec les fichiers qu'il décrit. Ne copiez pas celui d'un autre projet et ne modifiez pas ses empreintes à la main : l'algorithme dépend de leur relation avec ce dépôt précis.

## Prévisualiser sans mutation

Prévisualisation lisible :

```bash
sf update --dry-run
```

Prévisualisation exploitable par une machine :

```bash
sf update --dry-run --json > plan-mise-a-jour-saasfoundry.json
```

`--json` exige `--dry-run`. Le CLI réserve stdout à un seul objet JSON versionné et envoie les diagnostics sur stderr. Le rapport peut lister les actions de template, les migrations de modules en
attente avec le changement que chacune ferait (`moduleMigrations`), les modules choisis, les blocages de transition, codes de raison et remédiations exécutables, sans exposer le contenu des fichiers
candidats ni demander les secrets fournisseurs.

Un dry-run n'est pas un jeton d'autorisation pour l'application. Relisez-le, gardez un arbre Git propre, puis relancez une commande d'application qui exprime la même intention.

### Chaque fichier que la mise à jour écrit

L'aperçu liste chaque fichier que la vraie mise à jour écrit, sous la section qui l'écrit :

| Section du rapport      | Fichiers                                                                                                                                                                                      |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `templateUpdate`        | Les fichiers d'application générés d'un projet scaffoldé.                                                                                                                                     |
| `harnessRefresh`        | Les dépôts du harness : `.claude/skills/sf-*` et `.claude/docs/`.                                                                                                                             |
| `agentInstructions`     | La région générée d'`AGENTS.md`, les règles d'hôte (`.claude/rules/`), les copies partagées des skills (`.agents/skills/`), les agents de palier de chaque hôte déclaré, `.codex/hooks.json`. |
| `harnessSettings`       | `.claude/settings.json`.                                                                                                                                                                      |
| `codexInstructionLimit` | `.codex/config.toml`.                                                                                                                                                                         |
| `manifestWrites`        | `.saasfoundry.json`, avec les parties réécrites (`version`, `fileHashes`, `language`, `workflow.issueTypes`, `security`), et `.molten/project.json` quand son `ci.security` serait écrit.     |

Un rapport de simulation porte aussi `dependencyScan` (les contrôles que le projet a déjà, et si une vraie exécution demanderait : voir
[Un projet qui a déjà un contrôle](#un-projet-qui-a-deja-un-controle)), et `spikeType` quand la mise à jour apporte le type `sf-spike` : `addedToManifest`, et `board`, qui vaut `to-check` (une vraie
exécution interactive lit les types d'`organisation` et demande avant d'en créer un), `apps` (la racine d'un projet multirepo : lancez `sf update` dans chaque chemin d'`apps`), `no-board`,
`unsupported-host`, `no-organisation`, `unreadable-list` ou `other-tool` (voir [Les spikes dans un projet existant](#les-spikes-dans-un-projet-existant)). Un projet Jira porte `ticketKey` quand la
mise à jour a quelque chose à faire ou à dire de sa clé de projet (voir [La clé d'un projet Jira](#la-cle-d-un-projet-jira)).

`agentInstructions` est rendu à partir du projet tel que le rafraîchissement des templates ou du harness le laisserait : un fichier de skill que le rafraîchissement ajoute montre aussi sa copie
partagée sous `.agents/skills/`. Chaque liste (`update`, `add`, `conflict`, `remove`) contient des chemins relatifs au projet, si bien que les fichiers de chaque hôte se lisent sous leur répertoire.
L'aperçu lisible les compte par hôte, et la vraie mise à jour se termine sur les mêmes comptes pour ce qu'elle a écrit.

`.codex/hooks.json` compte le plus : Codex ignore un hook dont le texte a changé tant qu'il n'est pas de nouveau approuvé avec `/hooks`.

## Comparaison des fichiers à trois voies

Pour chaque chemin géré, le CLI compare :

| Entrée     | Signification                                              | Source                               |
| ---------- | ---------------------------------------------------------- | ------------------------------------ |
| **Base**   | Les octets enregistrés lors de la dernière gestion.        | `.saasfoundry.json` → `fileHashes`   |
| **Actuel** | Les octets présents dans l'arbre de travail.               | Lecture au moment de la mise à jour. |
| **Cible**  | Les octets que le CLI actuel générerait pour ce manifeste. | Régénération isolée.                 |

La décision reste conservative :

| Situation                                                   | Résultat                                                  |
| ----------------------------------------------------------- | --------------------------------------------------------- |
| Le template n'a pas changé.                                 | Aucune action.                                            |
| Le template a changé et l'actuel égale encore la base.      | Mise à jour sur place.                                    |
| Le projet contient déjà la cible.                           | Aucune action.                                            |
| Le template et le fichier actuel ont tous deux divergé.     | Stratégie de conflit.                                     |
| La cible ajoute un chemin absent.                           | Ajout.                                                    |
| La cible ajoute un chemin occupé par d'autres octets.       | Stratégie de conflit.                                     |
| La cible retire un fichier géré encore identique à la base. | Suppression par la procédure protégée des fichiers gérés. |
| La cible retire un fichier que vous avez modifié.           | Conservation.                                             |

Les chemins inscrits dans `unmanagedPaths` restent hors de la carte de propriété. Un nouveau chemin de template ou de module déjà occupé par d'autres octets devient un conflit. Un module ajouté
tardivement est préparé hors du projet et soumis à ces contrôles avant d'enregistrer sa version ou ses dépendances.

## Stratégies de conflit

| Stratégie           | Comportement sur un fichier divergent                                     | Quand l'utiliser                                                               |
| ------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `save-new` (défaut) | Conserve votre fichier et écrit la cible dans `<chemin>.saasfoundry.new`. | Vous voulez fusionner manuellement après relecture.                            |
| `keep`              | Conserve votre fichier sans sidecar.                                      | Votre version doit rester la source de vérité.                                 |
| `replace`           | Remplace votre fichier par la cible générée.                              | Vous avez versionné ou sauvegardé l'arbre et voulez explicitement le template. |

```bash
sf update --accept-template-updates --conflict-strategy save-new
```

`--accept-template-updates` évite la confirmation interactive pour les évolutions sans conflit. Il ne transforme pas les conflits `save-new` ou `keep` en installation de module réussie : tant qu'une
collision de module subsiste, le module n'est pas versionné et ses dépendances ne sont pas rafraîchies. Résolvez les chemins puis relancez la commande.

::: danger `replace` supprime vos octets locaux

Le CLI ne crée aucune sauvegarde du fichier remplacé. Versionnez l'arbre et inspectez la prévisualisation avant de choisir `replace`.

:::

## Versions épinglées et lockfile

Une mise à jour des modèles peut changer les versions qu'un `package.json` épingle (celle de la pile en 1.2.0 en a déplacé plusieurs dizaines). Votre `package-lock.json` garde les précédentes, et un
simple `npm install` ne les remplace pas : il laisse les anciennes versions hissées à la racine, là où chaque pair les résout (`@nestjs/jwt`, `@nestjs/swagger`, `react-dom`), et imbrique les nouvelles
sous le workspace qui les déclare. Le projet a alors deux copies de `@nestjs/common` et `@nestjs/core`, ou un `react` et un `react-dom` de versions différentes : `nest build` échoue sur
`INestApplication` (TS2345), les tests unitaires web sur « Incompatible React versions », et le paquet d'UI partagé sur deux `@types/react`.

`npm dedupe` ne corrige pas : il déplace la copie partagée vers la version la plus récente de la plage, pas vers la version épinglée. Supprimer seulement le lockfile non plus, car npm repart du
`node_modules` installé. Résoudre de nouveau le lockfile, `node_modules` et `package-lock.json` supprimés tous les deux, donne une seule copie de chacun.

Quand une mise à jour appliquée change une version épinglée (ou une entrée `overrides`) dans un `package.json` qu'un `package-lock.json` résout (la racine d'un monorepo, chaque application d'un
multirepo), elle nomme les versions et le lockfile, puis :

| Exécution                                       | Ce qui se passe                                                                                                                                                                                                                                                   |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interactive                                     | Elle demande s'il faut résoudre le lockfile de nouveau maintenant. Sur oui, elle recrée `package-lock.json` et `node_modules` avec la version de Node du `.nvmrc` du projet, puis lance `npm ls` sur les frameworks épinglés et signale ceux installés deux fois. |
| Interactive, réponse non                        | Elle affiche la commande à lancer, ci-dessous.                                                                                                                                                                                                                    |
| `--non-interactive`                             | Elle n'installe rien et affiche la commande à lancer, ci-dessous.                                                                                                                                                                                                 |
| La résolution échoue (réseau, registre)         | Le lockfile et le `node_modules` précédents sont remis en place, la commande pour réessayer est affichée, et la mise à jour sort avec le code 1. La mise à jour des modèles est déjà enregistrée.                                                                 |
| Un conflit sur `package.json` laissé en sidecar | Rien n'est résolu, puisque le fichier sur disque n'a pas changé : la mise à jour indique que le sidecar change des versions épinglées, et qu'il faudra résoudre le lockfile une fois la fusion faite.                                                             |
| Pas de `package-lock.json`                      | Rien n'est dit : le premier `npm install` résout les nouvelles versions.                                                                                                                                                                                          |

La commande, depuis le dossier qui contient le lockfile, avec la version de Node de son `.nvmrc` (`nvm use`) :

```bash
rm -rf node_modules package-lock.json && npm install
npm ls @nestjs/common @nestjs/core react react-dom @types/react @types/react-dom @prisma/client prisma --all
```

La seconde ligne liste chacun de ces frameworks avec toutes ses versions installées ; après la résolution, chacun n'apparaît qu'en une version. TypeScript n'est pas vérifié : l'API épingle la 5.9 et
l'application web la 6, exprès. Committez le nouveau `package-lock.json` avec la mise à jour. Un framework encore installé deux fois après la résolution est épinglé par une de vos propres dépendances
: `npm ls <nom> --all` montre laquelle.

### Le client Prisma suit la version de Prisma

L'API versionne son client Prisma généré sous `src/generated/prisma`, et ce client porte la version de Prisma qui l'a généré. Quand la mise à jour déplace la version épinglée de `prisma` (ou de
`@prisma/client`) de l'API, par exemple 7.10.0 → 7.10.1 avec le rafraîchissement de la 1.2.0, le client garde l'ancienne version, et le prochain `prisma generate` (les scripts de base, la préparation
des tests e2e) le réécrit et laisse l'arbre modifié. Lequel des deux cas s'applique dépend de la résolution du lockfile ci-dessus :

| La résolution du lockfile                                      | Le client Prisma                                                                                                                                                                    |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A eu lieu et a réussi (interactive, réponse oui)               | `sf update` le régénère juste après, avec `npx prisma generate` dans le dossier de l'API et la version de Node de son `.nvmrc`. Committez-le avec la mise à jour.                   |
| N'a pas eu lieu (`--non-interactive`, réponse non) ou a échoué | La commande est affichée parmi les étapes, après la résolution du lockfile : `cd apps/api && npx prisma generate` en monorepo, `npx prisma generate` depuis l'app API en multirepo. |
| La génération échoue                                           | Son erreur et la commande pour réessayer sont affichées, et la mise à jour sort avec le code 1.                                                                                     |
| Un conflit sur `package.json` laissé en sidecar change Prisma  | L'avertissement du sidecar ajoute la même commande, à lancer une fois la fusion installée.                                                                                          |

Lancez la commande une fois les dépendances installées à la nouvelle version : `prisma generate` utilise le CLI Prisma installé.

### Le client API suit son codegen

Un monorepo versionne le client API qu'orval génère sous `packages/api-client/src/generated`, et son hook de pre-commit lance `codegen:check` : `npm run codegen`, puis une comparaison avec le client
versionné. Le résultat dépend de la version épinglée d'orval dans `packages/api-client`, de celle de prettier qui le formate, et des deux fichiers qu'orval lit en plus de l'instantané OpenAPI,
`orval.config.ts` et le mutator `src/http-client.ts`. Quand la mise à jour change l'un d'eux, par exemple orval 8.28.1 → 8.47.0 avec le rafraîchissement de la 1.2.0, le client versionné ne correspond
plus et le premier commit après la mise à jour est refusé. `sf update` l'aligne comme il aligne le client Prisma :

| La mise à jour                                                                                        | Le client API                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| A déplacé la version d'orval ou de prettier, et la résolution du lockfile a eu lieu et a réussi       | `sf update` le régénère juste après, avec `npm run codegen` à la racine et la version de Node de son `.nvmrc`. Committez-le avec la mise à jour. |
| A déplacé la version, et la résolution n'a pas eu lieu (`--non-interactive`, réponse non) ou a échoué | `npm run codegen` est affiché parmi les étapes, après la résolution du lockfile.                                                                 |
| A réécrit `orval.config.ts` ou `src/http-client.ts` sans déplacer de version                          | Une exécution interactive le régénère aussitôt (l'orval installé est déjà le bon) ; une exécution `--non-interactive` affiche `npm run codegen`. |
| La génération échoue                                                                                  | Son erreur et la commande pour réessayer sont affichées, et la mise à jour sort avec le code 1.                                                  |
| Un conflit sur `package.json` laissé en sidecar change orval ou prettier                              | L'avertissement du sidecar ajoute `npm run codegen`, à lancer une fois la fusion installée.                                                      |

Le codegen lit l'instantané OpenAPI présent sur le disque (`apps/api/docs/openapi.json`), que la mise à jour ne touche pas : l'API le réécrit à son démarrage. Un changement du contrat de l'API y
apparaît au démarrage suivant, et `npm run codegen` aligne alors le client comme d'habitude. Un multirepo n'a pas de paquet de client API : rien de tout cela ne s'applique.

## Migrations et récupération

Une mise à jour peut combiner trois mécanismes distincts :

1. Les **migrations de manifeste** amènent les anciens schémas au format actuel.
2. Les **migrations de modules** exécutent la chaîne ordonnée de chaque module installé et n'avancent sa version qu'après succès.
3. Le **rafraîchissement du template** applique la comparaison ci-dessus ; ce n'est pas une migration de base de données de production.

### Les spikes dans un projet existant

Un projet généré avant le [type `sf-spike`](/fr/workflow/github-integration#les-spikes-le-type-sf-spike) le reçoit de `sf update`, en deux temps.

**Dans le manifeste.** La migration 006 (`declare-spike-type`) ajoute `sf-spike` à la fin de `workflow.issueTypes`. Chaque autre entrée reste telle quelle et à sa place : un type à vous, un type
renommé ou recoloré. Un type que vous avez retiré n'est pas remis. Une liste qui nomme déjà `sf-spike` n'est pas touchée, ni un projet sans `issueTypes` ou avec une liste vide, dont les tickets n'ont
pas de type. La migration ne s'exécute qu'une fois : si vous retirez ensuite `sf-spike`, aucune mise à jour ne le remet.

**Sur le board.** Un type d'issue GitHub appartient à l'organisation : en créer un change tous ses dépôts. `sf update` ne le fait jamais sans votre réponse :

| Cas                                                                          | Ce que fait `sf update`                                                                                                                                           |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dans un terminal                                                             | Lit les types de l'organisation, nomme ceux que votre manifeste déclare et qui lui manquent, et demande avant de les créer. La réponse par défaut est non.        |
| `--non-interactive`, ou sans terminal                                        | N'appelle pas GitHub, et affiche la commande à lancer.                                                                                                            |
| `--dry-run`                                                                  | N'appelle pas GitHub. Dit ce que ferait la vraie exécution ; avec `--json`, sous `spikeType`.                                                                     |
| Le board appartient à un compte personnel                                    | Ne crée rien : GitHub n'a de types d'issue que dans les organisations, donc `create-ticket spike` y refuse.                                                       |
| Pas de board, un board qui n'est pas sur github.com, ou un autre outil       | Ne crée rien, et dit pourquoi ou ce qu'il reste à faire, sans nommer l'hôte.                                                                                      |
| La racine d'un projet multirepo                                              | Ne regarde pas le board : les tickets s'ouvrent depuis les applications. Nomme chaque application où lancer `sf update` ; c'est sa mise à jour qui demande.       |
| Une entrée de la liste n'est pas un objet avec un nom                        | Ne regarde pas le board, et le dit : les scripts du workflow refusent une telle liste.                                                                            |
| Un script du workflow que vous avez modifié ne connaît pas encore les spikes | Ne regarde pas le board : un type créé là ne servirait à rien ici. Nomme chaque proposition `.saasfoundry.new` à fusionner d'abord, puis la commande.             |
| Pas de réseau, ou pas de droit sur l'organisation                            | Affiche la raison et la commande. Le reste de la mise à jour n'est pas touché, et son code de sortie ne change pas.                                               |
| La mise à jour échoue avant, ou vous faites Ctrl-C à cette question          | Affiche la commande avant de s'arrêter, puisqu'aucune mise à jour n'y revient. Au Ctrl-C, elle nomme aussi les modules d'`--add-modules` qu'elle n'a pas ajoutés. |

La question porte sur tous les types déclarés qui manquent à l'organisation, `sf-spike` ou un autre. La commande affichée fait le même travail plus tard, et demande le scope `admin:org` :

```bash
.claude/skills/sf-tool-github-projects/github-projects-cli.sh ensure-issue-types
```

Un projet sans le skill de board GitHub reçoit à la place une commande `gh api`, qui crée `sf-spike` seul. Dans un projet multirepo, chaque application a son propre manifeste : lancez aussi
`sf update` dans chacune.

### La clé d'un projet Jira

Un ancien manifeste désigne son projet Jira par une URL, `https://your-domain.atlassian.net/browse/ABC`. Un projet Jira est maintenant désigné par sa clé. La migration 007 (`jira-project-key`) lit la
clé dans `workflow.projectUrl`, l'écrit dans `workflow.ticketKey` et retire l'URL. Dans la même exécution, commitlint, les instructions générées et les applications d'un projet multirepo suivent la
clé, comme avec [`sf workflow set-ticket-key`](/fr/cli/sf-workflow#cles-de-ticket) : les commits et les branches s'écrivent alors avec `ABC-12`, et non plus avec `#12`.

Une clé n'est jamais devinée, et aucune sortie ne montre l'URL :

| Cas                                                                                                                                | Ce que fait `sf update`                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workflow.ticketKey` contient déjà la même clé                                                                                     | Retire l'URL.                                                                                                                                                                                       |
| L'URL ne nomme aucune clé, un tableau de bord par exemple                                                                          | Garde l'URL. Dit de lancer `sf workflow set-ticket-key <KEY>`, puis de retirer `workflow.projectUrl`.                                                                                               |
| `workflow.ticketKey` contient une autre clé, ou des numéros d'issue                                                                | Garde les deux, et dit la même chose.                                                                                                                                                               |
| Une application d'un projet multirepo nomme une autre clé ou un autre outil                                                        | N'aligne aucun fichier, nomme l'application et donne la commande qui aligne tout le projet sur la racine.                                                                                           |
| Une application contient encore une URL qui ne nomme aucune clé                                                                    | Nomme le manifeste de cette application, où vous retirez l'URL (`appsWithUrl`).                                                                                                                     |
| La ligne `Project URL` de la section workflow contient l'URL du manifeste                                                          | Remplace la ligne par la ligne `Project Key`, à la racine et dans chaque application.                                                                                                               |
| `AGENTS.md`, `CLAUDE.md` ou `README.md` contient ailleurs l'hôte de l'ancienne URL, ou la section workflow une autre `Project URL` | Garde la ligne, et nomme le fichier et le numéro de ligne, pas le contenu (`siteLines`). L'hôte n'est cherché que tant qu'un manifeste contient l'URL, et un fichier de plus de 1 Mio n'est pas lu. |
| `sf update` est lancé dans une application à côté de sa racine                                                                     | Dit de le lancer à la racine, qui fixe la clé de tout le projet (`runInRoot`).                                                                                                                      |
| Vous avez modifié un fichier qui suit la clé                                                                                       | Garde votre fichier, avec la nouvelle version dans `<fichier>.saasfoundry.new`.                                                                                                                     |
| L'exécution a été coupée après le manifeste                                                                                        | Le prochain `sf update` la termine. Une ligne `Project URL` peut rester dans la section workflow : `sf status` la nomme.                                                                            |
| `--dry-run`                                                                                                                        | N'écrit rien. Dit quels fichiers suivraient ; avec `--json`, sous `ticketKey` (`written`, `sidecars`, `byHand`, `urlKept`, …).                                                                      |

### CLAUDE.md passe dans AGENTS.md (harness v4)

`AGENTS.md` est le seul fichier d'instructions que lisent tous les agents de code, Claude Code compris (2.1.277 ou plus récent). Un projet installé avant garde ses instructions dans `CLAUDE.md`, et
Claude Code ignore `AGENTS.md` tant qu'un `CLAUDE.md` existe. La migration harness v3 → v4 les déplace, section par section, à la racine et dans chaque application d'un monorepo ou multirepo :

| Section de `CLAUDE.md`                                                                                    | Destination                                                                                                  |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Vos propres sections, la section `## Workflow System`                                                     | `AGENTS.md`, à l'identique et dans le même ordre                                                             |
| Une section du template encore identique à une version livrée par SaaSFoundry                             | `AGENTS.md`, dans sa formulation actuelle, neutre vis-à-vis de l'outil                                       |
| Une section livrée que la région générée contient désormais (onboarding, capacités, éditions de fichiers) | Retirée : la région `saasfoundry:generated` en fin d'`AGENTS.md` la régénère                                 |
| Une copie modifiée de l'une de ces sections                                                               | `AGENTS.md`, à l'identique sous **Kept from CLAUDE.md for review** : reprenez ce qui sert, puis supprimez-la |
| Les notes propres à Claude (hook de session, skills `/sf-<name>`, permissions)                            | `.claude/rules/claude-code.md`, déposé quand Claude Code est déclaré                                         |

`CLAUDE.md` n'est supprimé qu'une fois `AGENTS.md` écrit et chaque section déplacée relue dedans. Si `AGENTS.md` est un fichier que vous avez écrit et non le pont généré, rien n'est écrasé : la
proposition va dans `AGENTS.md.saasfoundry.new` et les deux fichiers restent jusqu'à ce que vous les fusionniez. Un `CLAUDE.local.md` n'est jamais supprimé ; la mise à jour le signale, car tant qu'il
existe Claude Code ignore toujours `AGENTS.md`.

Les ponts générés sont reconnus à leurs octets, quelle que soit la version qui les a écrits : les v1.0.0 et v1.0.1 publiées comme le CLI actuel. Un `CLAUDE.md` qui n'est que le pont généré vers un
`AGENTS.md` est supprimé, car il cache `AGENTS.md` à Claude Code ; il n'est pas pris pour un `CLAUDE.md` que vous avez écrit, ce qui laissait votre `AGENTS.md` à côté d'un sidecar. Un `AGENTS.md` qui
n'est que le pont généré vers votre `CLAUDE.md` est remplacé, pas conservé comme un fichier à vous.

Une section déplacée à l'identique peut citer un fichier que le déplacement supprime : une ligne de l'arborescence du projet comme `└── CLAUDE.md     # API-specific context`, ou « Check
`apps/api/CLAUDE.md` ». La mise à jour fait pointer chacune de ces références vers l'`AGENTS.md` voisin (`apps/api/CLAUDE.md` devient `apps/api/AGENTS.md`), pour que le texte déplacé ne cite pas un
fichier qui n'existe plus. Elle ne le fait que là où le texte ne laisse aucun doute : un chemin avec un dossier, ou une entrée d'une arborescence dessinée, qui cite un `CLAUDE.md` que la mise à jour
supprime. Un nom seul dans une phrase (« Mettez CLAUDE.md à jour quand… ») peut désigner le fichier comme simplement l'étiqueter : il est conservé tel que vous l'avez écrit et signalé (voir l'aperçu
ci-dessous et l'avis que la mise à jour affiche). Un `CLAUDE.md` qui reste (une application dont vous avez écrit l'`AGENTS.md`), `CLAUDE.local.md`, `~/.claude/CLAUDE.md`, un lien vers un autre site et
tout le reste du texte sont conservés. Un projet déplacé par la version 1.1.0, qui a laissé ces références, voit ce qui reste signalé par [`sf status`](/fr/cli/sf-status#instructions-des-agents)
(`instructionReferences`) et le corrige à la main.

Prévisualisez d'abord : `sf update --dry-run --json` liste chaque section sous `moduleMigrations`, avec son action (`move`, `refresh`, `drop`, `keep-for-review`), sa source et sa cible. Chaque
référence qu'elle ferait pointer vers un `AGENTS.md` a sa propre entrée `rewrite`, avec la ligne du `CLAUDE.md` dont elle vient ; chaque nom seul qu'elle laisserait est une entrée `report` avec sa
ligne.

Lorsqu'un projet `harness` reçoit le stack technique, SaaSFoundry utilise une transaction journalisée. Un prochain `sf update --target-profile full` tente d'abord une récupération sûre si un processus
s'est arrêté pendant la transition. S'il ne peut prouver ni commit complet ni retour arrière sûr, il s'arrête et signale les chemins non résolus.

Les changements de base applicative restent une opération de l'équipe. Relisez les changements Prisma ou SQL générés et utilisez les commandes du projet adaptées à l'environnement ; `sf update` ne
promet pas de migrer les données de production.

### Agents de palier

Chaque mise à jour rafraîchit les [agents de palier](/fr/cli/sf-agents#agents-de-palier) des agents de développement déclarés, à partir de la grille de routage actuelle et des surcharges `routing` du
projet : un fichier intact est réécrit, un fichier modifié reçoit un fichier `.saasfoundry.new`. Un harness géré sans liste `agents` est traité comme Claude Code et ne reçoit que les fichiers
`.claude/agents/sf-<tier>.md` ; ses autres fichiers d'instructions restent tels quels.

### Capture des délégations et permissions (harness v5)

`.claude/settings.json` est votre fichier, et `sf update` y maintient deux choses à jour à **chaque exécution**, sans question ni option (`--non-interactive` compris) :

- les **hooks** : celui qui met l'état du projet sous les yeux de la session à son démarrage (`SessionStart`, qui exécute le CLI propre au projet et non un `sf` nu, voir
  [le hook de début de session](/fr/cli/sf-status#le-hook-de-debut-de-session)), et ceux qui enregistrent chaque délégation routée dans le registre du clone (`SubagentStop` pour les agents
  `sf-<tier>`, `PostToolUse` sur l'outil de délégation), voir [capture et signaux](/fr/cli/sf-agents#capture-et-signaux) ;
- le **hook de garde** (`PreToolUse` sur les outils Bash et PowerShell), qui refuse l'échappatoire, le `--skip-local-ci` et le label de nature qu'un agent s'applique de lui-même, ainsi que la fusion,
  le `ready-pr` et le consentement à la délégation d'un agent délégué, voir [le hook de garde](/fr/cli/sf-agents#le-hook-de-garde). La v1.1.0 n'en avait pas : la mise à jour l'ajoute, après un hook
  `PreToolUse` que vous avez écrit, qui reste ;
- les **règles de permission** qui laissent l'agent lire une route, le consentement à déléguer et le rapport de routage sans demander, tandis que les formes qui écrivent une preuve (`--record`,
  `--retry-of`) demandent toujours.

C'est la même fusion que `sf agents refresh --scope shared` : `sf agents refresh` n'est donc plus nécessaire après une mise à jour pour cela. La migration du harness v4 → v5
(`wire-delegation-capture`) est aussi cette fusion : un harness installé par une version antérieure, v1.0.1 comprise, la reçoit à la mise à jour qui le passe en v5, avec les agents de palier et le
déplacement vers `AGENTS.md` que chaque mise à jour faisait déjà. La migration ne dépose rien d'autre, et n'écrit jamais le consentement à déléguer : seule votre propre réponse l'enregistre
(`sf agents delegation`).

| Situation                                                                                                                                                                    | Résultat                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Le fichier n'a pas les hooks ou les règles.                                                                                                                                  | Ils sont fusionnés. Vos clés, hooks et règles restent, dans leur ordre ; le résumé nomme le fichier.                                                                                                                                                                                          |
| Le fichier a tout.                                                                                                                                                           | Rien n'est écrit : mêmes octets, même date de modification, rien d'affiché.                                                                                                                                                                                                                   |
| Il n'y a pas de fichier.                                                                                                                                                     | Il est créé avec les hooks et les règles du harness.                                                                                                                                                                                                                                          |
| Le fichier est un lien symbolique, un lien physique, ou un texte qui n'est pas un objet JSON.                                                                                | Il reste tel quel et la proposition fusionnée va dans `.claude/settings.json.saasfoundry.new` ; la mise à jour continue.                                                                                                                                                                      |
| `hooks` n'est pas un objet, un événement de hook n'est pas une liste de groupes de hooks, `permissions` n'est pas un objet, ou son `allow` ou son `ask` n'est pas une liste. | Pareil : il reste tel quel et la proposition va dans le sidecar, avec la raison dans le résumé. La fusion aurait écrasé ce que vous avez écrit.                                                                                                                                               |
| Le hook est la commande `sf agents outcome capture` nue qu'écrivait une première version.                                                                                    | Elle est remplacée par la commande qui résout le CLI propre au projet.                                                                                                                                                                                                                        |
| Le hook est la commande de capture que la v1.1.0 a livrée (elle écartait la sortie du CLI).                                                                                  | Elle est remplacée, dans `.claude/settings.json` et dans `.codex/hooks.json`, par la commande qui laisse passer la décision du CLI, jamais laissée à côté. Une copie modifiée à la main est la vôtre et reste.                                                                                |
| Le hook `SessionStart` est la commande `sf status --claude-friendly --no-network` nue (ou avec `--agent-friendly`) qu'écrivait la 1.0.x.                                     | Elle est remplacée par la commande qui résout le CLI propre au projet ; vos autres hooks `SessionStart` restent. Un hook que vous avez écrit avec d'autres options est le vôtre et reste.                                                                                                     |
| Le hook de capture ou de garde est la commande livrée par la v1.2.0 (elle sortait en silence quand le CLI atteint ne savait pas l'exécuter).                                 | Elle est remplacée, dans les deux fichiers, par la commande qui note un tel CLI dans le journal des erreurs de capture (et, pour le garde, laisse atteindre le garde une ligne qui n'est pas une commande simple), jamais laissée à côté. Une copie modifiée à la main est la vôtre et reste. |

**Le hook de capture de la v1.1.0 est remplacé, et Codex doit approuver le nouveau.** La commande de la v1.1.0 se terminait par `>/dev/null 2>&1`, si bien qu'un délégué qui oubliait sa ligne de fin ne
pouvait pas la recevoir en réclamation ; la nouvelle laisse la stdout du CLI parvenir à l'hôte (voir [réclamer la ligne manquante](/fr/cli/sf-agents#reclamer-la-ligne-manquante)). La fusion des
réglages n'ajoute qu'une commande dont la chaîne exacte manque : le texte de la v1.1.0 est donc reconnu, octet pour octet, et remplacé dans les deux fichiers. Claude Code lit la nouvelle commande à sa
prochaine session. **Codex n'exécute un hook de projet qu'une fois approuvé, et l'approbation suit le texte du hook** : quand `sf update` ou `sf agents refresh` remplace la commande dans
`.codex/hooks.json`, il affiche
`.codex/hooks.json: the delegation capture hook was replaced. Codex skips a changed project hook until it is trusted: review and trust it with /hooks, or delegations stay unrecorded.` Tant que vous ne
l'avez pas fait, les délégations Codex ne sont pas enregistrées. L'avis n'est donné qu'une fois : la mise à jour suivante n'a plus rien à remplacer.

**Le hook de garde est nouveau, et Codex doit lui aussi l'approuver.** La même fusion ajoute le garde `PreToolUse` à `.claude/settings.json` (matcher `Bash|PowerShell`) et à `.codex/hooks.json`
(matcher `Bash`), après les hooks `PreToolUse` que vous avez écrits, qui sont conservés. `sf update` et `sf agents refresh` affichent une fois
`.codex/hooks.json: the PreToolUse guard hook was added or replaced. Codex skips a project hook until it is trusted: review and trust it with /hooks, or the guard does not run.` Tant que vous ne
l'avez pas approuvé, Codex n'exécute pas le garde ; `sf status` dit `guard declared` pour Codex, jamais `enforced`. Un projet qui a modifié une commande `PreToolUse` à lui n'est pas touché.

**Le garde refuse désormais une ligne de shell qui n'est pas une commande simple, et la mise à jour n'écrit rien pour cela.** Le hook de garde lit aussi la forme de la ligne qu'un agent s'apprête à
lancer, et refuse un enchaînement (`&&`, `;`, `||`), une substitution `$(…)`, une boucle, un script en ligne et un fichier écrit par heredoc, en nommant le découpage à faire (voir
[une ligne de shell qui n'est pas une commande simple](/fr/cli/sf-agents#une-ligne-de-shell-qui-n-est-pas-une-commande-simple)). Le défaut est `refuse`, par absence : un projet mis à jour depuis une
version antérieure l'obtient sans réglage dans `.saasfoundry.json`, sans hausse de `manifestVersion` ni migration. Une fois les hooks en place, la mise à jour affiche une ligne,
`The guard hook now refuses a shell line that is not one plain command … To flag it without refusing, run sf agents shell-guard warn; to stop checking the shape of a line, run sf agents shell-guard off.`,
et, pour un projet qui a déjà choisi, le mode dans lequel il est. La ligne est affichée pour un harness qui déclare Claude Code ou Codex, et pas lors d'une simulation. La mise à jour n'enregistre
jamais le mode : seul `sf agents shell-guard` le fait. La ligne du hook change aussi (le filtre élargi), ce qui explique que la ligne ci-dessus remplace la commande de la v1.2.0 et que Codex demande
d'approuver de nouveau le hook.

**La mise à jour nomme le CLI qu'atteindront les hooks.** Les hooks de garde et de capture lancent `node_modules/.bin/saasfoundryai`, puis `saasfoundryai` dans le PATH, jamais le CLI qui a fait la
mise à jour : un `npx saasfoundryai-cli@<version> update` a disparu une fois terminé. Un projet généré ne dépend pas de `saasfoundryai-cli` : ses hooks atteignent donc l'installation globale, qui peut
être plus ancienne et ne pas connaître `agents guard`. Une fois les hooks en place, la mise à jour dit quel CLI ils atteignent, `The guard and capture hooks run /usr/local/bin/saasfoundryai 1.3.0.`,
et, quand ce CLI ne sait pas les exécuter ou est antérieur à la version vers laquelle le projet vient d'être mis à jour, le dit pour chaque hook et donne la commande pour le mettre à jour
(`npm install -D saasfoundryai-cli@<version>` dans le projet, ou `npm install -g saasfoundryai-cli@<version>`). `sf status` le signale jusque-là (voir
[le hook de garde](/fr/cli/sf-status#le-hook-de-garde)). Rien n'est dit pour un projet sans ces hooks.

Aucune version de module n'est incrémentée pour cela : le hook est livré par la fusion des réglages qui s'exécute à chaque mise à jour, et non par le jeu de fichiers d'un installeur, il n'y a donc
aucune migration de module à prévisualiser ou à lancer. Un projet qui a écrit lui-même exactement `sf status --claude-friendly --no-network` perd cette ligne à la prochaine mise à jour, puisqu'on ne
peut pas la distinguer de celle qu'a écrite le harness ; la commande résolue prend sa place.

**Un simple `sf update` n'ajoute que.** Il ne retire jamais une règle de vos `permissions` : une règle ajoutée volontairement reste, exécution après exécution. Les seules règles que le harness retire
un jour sont les deux qu'une version de développement avait pré-approuvées, `Bash(sf agents outcome record *)` et `Bash(sf agents outcome mark *)` : elles écrivent une preuve dont le routage tient
compte, le harness les laisse donc demander. Cela se produit **une seule fois, dans la migration du harness v4 → v5, et dans `sf agents refresh`**, jamais dans la fusion de chaque mise à jour, et
chaque règle retirée est nommée dans la sortie (et dans l'aperçu de `--dry-run`).

Elle s'applique à la racine du projet, et à chaque dépôt d'application d'un projet multirepo qui a un `.claude/`. Elle ignore un harness `managed: false`, un harness dont les agents déclarés excluent
Claude Code, et une adoption en référence seule, dont les instructions demandent à l'agent de ne pas modifier réglages, hooks ni permissions.

Un projet généré part des mêmes hooks et règles : les trois templates `.claude/settings.json` du scaffold les portent. Comme la fusion possède le fichier, il ne fait plus partie de la comparaison des
templates : un changement de template ne transforme jamais un fichier déjà mis à jour par la fusion en conflit.

Prévisualisez : `sf update --dry-run` liste le fichier sous `harnessSettings` du rapport (`merged`, `created`, `sidecar`), ou dans l'aperçu de la migration `wire-delegation-capture` en attente quand
le harness est encore sous la v5.

### Le contrôle de sécurité des dépendances (harness v6)

Un projet installé avant le contrôle n'en a aucun. La migration harness v5 → v6 (`add-dependency-security`) dépose `scripts/saasfoundry/dependency-scan.cjs`,
`scripts/saasfoundry/dependency-policy.cjs`, `scripts/saasfoundry/dependency-report.schema.json` (le schéma du rapport que le contrôle écrit), `security/dependencies.json` et
`.github/workflows/dependency-security.yml`, avec les mêmes octets que `sf new`, et enregistre les références de ce qu'elle a écrit pour que le prochain rafraîchissement suive la CLI.

- Un projet qui porte déjà le contrôle d'avant son rapport (la même version 6 du harness) reçoit le fichier de schéma au prochain `sf update`, comme un nouveau fichier du harness ; son workflow et son
  script suivent la CLI comme tout autre fichier suivi, et une copie que vous avez modifiée reste telle quelle, avec la version de la CLI à côté dans `<chemin>.saasfoundry.new`.
- Un **projet harness seul** sans lockfile npm ni `go.mod` ne reçoit rien, et la mise à jour dit pourquoi : le contrôle n'a rien à lire.
- Le contrôle n'est ajouté qu'à l'installation, pour l'instant : un projet qui n'avait rien à contrôler à ce moment-là et a quelque chose plus tard apprend par `sf update` qu'il ne porte aucun
  contrôle, et rien n'est installé. Un projet qui **lance déjà un contrôle** à lui est un autre cas : voir [Un projet qui a déjà un contrôle](#un-projet-qui-a-deja-un-controle), et
  `sf security scan replace` pour lui apporter celui du harness.
- Un fichier de ce nom que le harness n'a pas écrit, ou que vous avez modifié, reste tel quel ; la version de la CLI va dans `<chemin>.saasfoundry.new`.
- `security/dependencies.json` est à vous : écrit s'il est absent, jamais réécrit.
- Un **projet généré** reçoit les mêmes fichiers par le rafraîchissement des templates, comme tout nouveau fichier de template.

Prévisualiser : `sf update --dry-run` liste les fichiers dans l'aperçu de la migration `add-dependency-security` en attente. La politique et ce qui bloque sont décrits dans
[Sécurité des dépendances](/fr/guide/dependency-security).

#### Déclarer le contrôle

Quand le contrôle du harness est installé, chaque `sf update` le déclare là où les outils le lisent : `security.scan` dans `.saasfoundry.json`, et `ci.security` dans le `.molten/project.json` du dépôt
quand il existe (jamais créé). Ce n'est pas une migration : le champ est facultatif, et un projet qui ne l'a pas se comporte comme avant. L'étape s'exécute à chaque mise à jour, y compris quand rien
d'autre n'est à faire, et une deuxième exécution ne change rien.

- Un `security.scan` que le manifeste contient déjà n'est jamais remplacé. Le `ci.security` de `.molten/project.json` est ajouté s'il est absent, et seule cette clé est écrite : le reste du fichier
  reste identique octet pour octet.
- Un `ci.security` qui **diffère** n'est jamais écrasé en silence. Un `sf update` interactif demande (`replace`, `adopt` ou `leave`) ; avec `--non-interactive`, `--dry-run` ou `--json`, la mise à jour
  n'écrit rien, affiche les deux déclarations et la commande à lancer, `sf security declare --molten <replace|adopt|leave>`.
- Un `.molten/project.json` illisible, ou qui est un lien, n'est pas touché et la mise à jour le dit.
- Dans un multirepo, chaque dépôt est déclaré dans son propre manifeste et son propre `.molten/project.json`.

Prévisualiser : `sf update --dry-run` liste `.saasfoundry.json` (`security`) et `.molten/project.json` (`ci.security`) sous `manifestWrites`, et n'écrit rien. La commande, ses choix et la forme de la
déclaration sont décrits dans [`sf security`](./sf-security.md).

#### Un projet qui a déjà un contrôle

Un projet a un seul contrôle de dépendances. Avant que le harness installe le sien (la migration v5 → v6, un rafraîchissement des templates, `sf new --profile harness`), `sf update` cherche un
contrôle que le projet a déjà : un job de workflow qui lance un scanner connu, un `security.scan` dans le manifeste, un `ci.security` dans `.molten/project.json`. S'il en trouve un, le harness
n'installe aucun second contrôle.

- Un `sf update` **interactif** pose une seule question : garder le contrôle du projet, le remplacer par celui du harness, ou décider plus tard. La réponse est enregistrée sous `security.choice` dans
  `.saasfoundry.json` et la question n'est plus jamais posée. `keep` déclare le contrôle du projet et n'installe rien ; `replace` ne retire que les workflows de contrôle entiers que vous confirmez
  (chacun avec non par défaut) et installe le contrôle du harness. Un job de contrôle dans un workflow qui fait autre chose est nommé et jamais modifié. Plus tard redemande au prochain `sf update`
  interactif.
- Un `sf update` **scripté** (`--non-interactive`, `--json`) n'installe jamais un second contrôle, ne demande jamais et ne retire jamais rien. Il nomme le contrôle trouvé et les commandes qui décident
  : `sf security scan keep` ou `sf security scan replace`.
- `sf update --dry-run` ne demande rien et n'écrit rien. Avec `--json`, il rapporte le contrôle sous `dependencyScan` : le `choice` enregistré, les contrôles `found`, `wouldAsk` (une vraie exécution
  interactive demanderait) et `harnessMayInstall`. Un projet sans autre contrôle n'a pas de clé `dependencyScan`.
- Une fois décidé, le rafraîchissement des templates tient le choix : dans un dépôt où le harness n'installe aucun contrôle, il ne rajoute pas les fichiers du contrôle et ne réécrit pas ceux qui sont
  là.
- Un agent qui lit `sf update` ou `sf status` et voit un contrôle sans choix enregistré le demande une fois au développeur, puis lance la commande que le développeur choisit. Les commandes qui
  enregistrent le choix sont celles du développeur : un agent délégué en est refusé.

Les commandes, les options et ce qui est retirable sont dans [`sf security scan`](./sf-security.md#sf-security-scan) ; la détection et les règles dans
[Sécurité des dépendances](/fr/guide/dependency-security#un-projet-qui-a-deja-un-controle).

### Limite d'instructions de Codex

Codex charge l'`AGENTS.md` de chaque dossier, de la racine Git jusqu'à celui où il démarre, et cesse d'ajouter des fichiers dès que la taille cumulée atteint `project_doc_max_bytes`, 32 Kio par
défaut. Ce qu'il coupe, c'est la fin, là où se trouvent les règles de workflow, de délégation et de worktrees. Une fois un monorepo passé à `AGENTS.md`, le fichier racine plus celui d'une application
(`apps/api/AGENTS.md`, `apps/web/AGENTS.md`) peut dépasser cette limite.

Quand le projet déclare l'agent `codex` et qu'une de ces chaînes dépasse la limite, le rafraîchissement des instructions d'agent que lance `sf update` (comme `sf agents refresh` et
`sf agents enable codex`) règle `project_doc_max_bytes` dans `.codex/config.toml` sur la plus longue chaîne plus un quart, arrondie aux 16 Kio supérieurs (une chaîne de 37 Ko donne 49152).

| Situation                                                                   | Résultat                                                                                                             |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Pas de `.codex/config.toml`.                                                | Il est créé avec la seule clé, sous un commentaire qui dit pourquoi.                                                 |
| Le fichier existe sans la clé.                                              | La clé est ajoutée à la table racine, avant la première `[table]` ; toutes les autres lignes restent telles quelles. |
| Le fichier fixe une valeur plus petite.                                     | Seule cette valeur est remplacée ; le reste de la ligne, commentaire compris, reste.                                 |
| Le fichier fixe une valeur qui couvre déjà la plus longue chaîne.           | Rien n'est écrit. La valeur n'est jamais abaissée.                                                                   |
| La valeur n'est pas un entier simple, ou le fichier est un lien symbolique. | Il reste tel quel et un avertissement le signale.                                                                    |
| Codex n'est pas déclaré, ou toutes les chaînes tiennent.                    | Rien n'est écrit.                                                                                                    |

`sf update --dry-run` l'annonce sous `codexInstructionLimit` dans le rapport (fichier, valeur actuelle et nouvelle, dossier et sa taille), en mesurant les `AGENTS.md` tels que la mise à jour les
laissera, y compris le passage de CLAUDE.md à AGENTS.md en attente. Codex ne lit le `.codex/config.toml` d'un projet qu'une fois ce projet approuvé (trusted) ; `sf status` rapporte alors
`codexInstructionSize` à `ok`.

Aucune version de module n'est incrémentée : la clé est écrite par le rafraîchissement des instructions d'agent qui tourne à chaque mise à jour, comme `.codex/hooks.json`, pas par le jeu de fichiers
d'un installeur. Les instructions ne sont pas raccourcies ici ; ce travail est suivi à part.

## Ajouter des capacités après la création

Sélection interactive :

```bash
sf update
```

Prévisualisation et application scriptées :

```bash
sf update --dry-run --json --add-modules email,analytics
sf update --non-interactive --add-modules email,analytics
```

Les choix disponibles dépendent du manifeste. Le catalogue comprend e-mail, stockage, analytics, PWA, SRS, les skills outils supportés et l'alias de compatibilité du harness pour un profil `stack`. Un
module déjà installé est ignoré.

### Converger vers le profil complet

Les transitions V1 sont uniquement additives :

| Profil actuel               | `--target-profile full`                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `harness`                   | Planifie puis ajoute un stack monorepo ou multirepo si chaque chemin candidat est absent ou strictement identique. |
| `stack`                     | Ajoute le harness de développement géré. `--add-modules harness` reste l'alias compatible.                         |
| `full`                      | Réussit sans modification.                                                                                         |
| `projection` multirepo      | S'arrête et renvoie vers le coordinateur racine.                                                                   |
| `unknown` ou `inconsistent` | S'arrête avec une remédiation du manifeste.                                                                        |

La V1 ne retire pas de module, ne regroupe ni ne sépare les dépôts, ne convertit pas monorepo↔multirepo et ne quitte pas le profil `full`.

```bash
sf status --json --no-network
sf update --target-profile full --dry-run --json
sf update --target-profile full
```

Pour une transition harness → full non interactive, fournissez tous les choix techniques requis :

```bash
sf update --non-interactive \
  --target-profile full \
  --structure monorepo \
  --db-setup manual \
  --db-type postgresql \
  --email-service none \
  --s3-setup manual \
  --no-analytics \
  --pwa
```

Une collision non gérée sur un chemin technique bloque tout l'ajout initial du stack ; aucune stratégie de conflit ne force cette adoption. Les transitions de profil fonctionnent sur macOS, Linux et
Windows via WSL en V1. Windows natif s'arrête avant mutation.

## Adopter un projet bêta vérifié

Un projet généré avant les manifestes ne peut pas suivre le cycle normal sans base de confiance. La V1 supporte uniquement la sortie multirepo vérifiée du paquet publié `saasfoundry-cli@1.0.0-beta`.

Prévisualisez et récupérez l'empreinte du plan :

```bash
sf update --adopt-legacy --dry-run --json \
  --project-name mon-app \
  --main-branch main
```

Appliquez exactement ce plan relu :

```bash
sf update --adopt-legacy \
  --project-name mon-app \
  --main-branch main \
  --adopt-plan <empreinte>
```

L'adoption vérifie la structure historique et les octets inspectés, puis écrit uniquement `.saasfoundry.json`. Elle ne remplace jamais un manifeste existant. Toute modification inspectée invalide
l'empreinte. Les options d'adoption ne se combinent pas avec les options modules, workflow, stack, SRS ou secrets ; lancez ensuite une mise à jour normale.

La bêta publiée ne générait pas de monorepo : les reconstructions synthétiques d'un monorepo bêta ne sont pas éligibles.

## Automatisation et secrets

Gardez les secrets hors des commandes générées et de l'historique shell. Les variables disponibles à l'application comprennent :

| Secret               | Variable d'environnement        |
| -------------------- | ------------------------------- |
| Mot de passe de base | `SF_UPDATE_DB_PASSWORD`         |
| Clé API MailerSend   | `SF_UPDATE_MAILERSEND_API_KEY`  |
| Clé d'accès S3       | `SF_UPDATE_S3_ACCESS_KEY`       |
| Secret S3            | `SF_UPDATE_S3_SECRET_KEY`       |
| Clé Context7         | `SF_UPDATE_CONTEXT7_API_KEY`    |
| Jeton Atlassian      | `SF_UPDATE_ATLASSIAN_API_TOKEN` |
| Jeton Notion         | `SF_UPDATE_NOTION_API_TOKEN`    |
| Jeton Figma          | `SF_UPDATE_FIGMA_API_TOKEN`     |

Exemple :

```bash
SF_UPDATE_MAILERSEND_API_KEY="$MAILERSEND_KEY" \
  sf update --non-interactive \
  --add-modules email \
  --accept-template-updates
```

## Checklist de récupération

Avant une mise à jour importante :

```bash
git status
sf status --agent-friendly --no-network
sf update --dry-run --json > plan-mise-a-jour-saasfoundry.json
```

Puis :

1. Versionnez ou sauvegardez l'arbre actuel.
2. Relisez le rapport et résolvez ses blocages.
3. Appliquez avec `save-new` sauf si un écrasement est intentionnel.
4. Inspectez `git diff` et chaque sidecar `.saasfoundry.new`.
5. Fusionnez ou écartez chaque sidecar explicitement, puis supprimez-le.
6. Si la mise à jour a changé des versions épinglées sans que vous la laissiez résoudre le lockfile, résolvez-le de nouveau (voir [Versions épinglées et lockfile](#versions-epinglees-et-lockfile)),
   puis lancez le `prisma generate` qu'elle a affiché si elle a déplacé la version de Prisma (voir [Le client Prisma suit la version de Prisma](#le-client-prisma-suit-la-version-de-prisma)) et le
   `npm run codegen` qu'elle a affiché si elle a changé le codegen du client API (voir [Le client API suit son codegen](#le-client-api-suit-son-codegen)).
7. Lancez le build, le lint, les tests et la procédure de base requise par le projet généré.
8. Versionnez ensemble les fichiers mis à jour, `package-lock.json`, les clients Prisma et API régénérés et `.saasfoundry.json`.

Si la commande échoue, suivez son message de récupération et relancez la même commande après correction. Ne supprimez pas les journaux de transition et ne réécrivez pas les empreintes de propriété
manuellement.

## Options

| Option                                                              | Description                                                            | Défaut      |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------- |
| `--non-interactive`                                                 | Échouer si une valeur obligatoire manque, sans poser de question.      | -           |
| `--dry-run`                                                         | Prévisualiser sans écrire ni lancer d'installateur.                    | -           |
| `--json`                                                            | Avec `--dry-run`, produire un objet JSON versionné sur stdout.         | -           |
| `--target-profile <profile>`                                        | Ajouter la capacité manquante pour atteindre `full` ; seule valeur V1. | -           |
| `--project-description <text>`                                      | Description utilisée lorsqu'un harness ajoute le stack.                | dérivée     |
| `--structure <structure>`                                           | `monorepo` ou `multirepo` pour harness → full.                         | -           |
| `--db-setup <setup>`                                                | `docker`, `credentials` ou `manual`.                                   | -           |
| `--db-type <type>`                                                  | `postgresql` ou `sql`.                                                 | -           |
| `--db-host`, `--db-port`, `--db-user`, `--db-password`, `--db-name` | Choix de base avec identifiants.                                       | -           |
| `--api-port`, `--web-port`                                          | Ports hôte API et web explicites.                                      | automatique |
| `--email-service <service>`                                         | `none` ou `mailersend`.                                                | -           |
| `--analytics` / `--no-analytics`                                    | Inclure ou ignorer Analytics dans un nouveau stack.                    | -           |
| `--pwa` / `--no-pwa`                                                | Inclure ou ignorer le support PWA.                                     | -           |
| `--accept-template-updates`                                         | Appliquer les évolutions sans conflit sans confirmation.               | -           |
| `--conflict-strategy <strategy>`                                    | `keep`, `replace` ou `save-new`.                                       | `save-new`  |
| `--add-modules <modules>`                                           | Modules à ajouter, séparés par des virgules.                           | -           |
| `--workflow <preset>` / `--no-workflow`                             | Configurer `solo`, `saasfoundry`, `none`, ou aucun workflow.           | -           |
| `--adopt-legacy`                                                    | Inspecter ou adopter un multirepo bêta vérifié.                        | -           |
| `--adopt-plan <fingerprint>`                                        | Appliquer le plan d'adoption exact déjà relu.                          | -           |
| `--project-name <name>`                                             | Nom généré d'origine pour la vérification historique.                  | dossier     |
| `--main-branch <branch>`                                            | Branche historique commune si elle n'est pas prouvée automatiquement.  | détectée    |
| `--s3-setup <setup>`                                                | Mode de stockage pour une transition ou un ajout compatible.           | -           |
| `--srs-backend <backend>`                                           | Backend SRS ; la V1 supporte `notion`.                                 | -           |
| `--srs-parent-page-input <url>`                                     | URL ou ID de la page racine SRS.                                       | -           |

Des options supplémentaires existent pour les secrets et intégrations des modules activés. Utilisez `sf update --help` pour la liste exhaustive actuelle.

## Poursuivre le cycle

- [Comprendre le modèle de mise à jour complet](/fr/guide/updating-projects)
- [Inspecter l'état du projet](/fr/cli/sf-status)
- [Comparer monorepo et multirepo](/fr/guide/monorepo-vs-multirepo)
- [Comprendre le cycle SRS](/fr/srs/lifecycle)
