# Skills d'outils

Les **skills d'outils** connectent l'agent de code du projet à des services externes : documentation de bibliothèques, tickets, fichiers de design et espaces de travail. Elles s'installent à la
demande avec `sf new` ou `sf update --add-modules <skill>`. Celles qui nécessitent une authentification utilisent le **système d'identifiants multi-comptes** de SaaSFoundryAI afin de passer d'une
identité personnelle à une identité client ou professionnelle avec une seule commande.

## Deux familles de skills d'outils

| Famille          | Identifiants                 | Changement de compte    | Exemples                                               |
| ---------------- | ---------------------------- | ----------------------- | ------------------------------------------------------ |
| **API publique** | Aucun, niveau anonyme        | Sans objet              | `sf-tool-context7`                                     |
| **Authentifiée** | Jeton ou clé API par service | Oui, via `sf tools use` | `sf-tool-atlassian`, `sf-tool-notion`, `sf-tool-figma` |

Les skills d'outils du workflow forment une troisième famille : une seule est installée par projet selon le tableau configuré. GitHub Projects fournit le workflow V1 complet. Les adaptateurs Jira et
Linear restent expérimentaux. Notion est le backend SRS V1 complet, mais pas un gestionnaire de workflow complet. Consultez le [système de workflow](/fr/workflow/introduction).

## Skills disponibles

| Skill                                     | Usage                                           | Identifiants                  |
| ----------------------------------------- | ----------------------------------------------- | ----------------------------- |
| [`sf-tool-context7`](#sf-tool-context7)   | Documentation récente de React, NestJS, Prisma… | Aucun, API publique gratuite  |
| [`sf-tool-atlassian`](#sf-tool-atlassian) | Tickets Jira et wiki Confluence                 | E-mail Atlassian et jeton API |
| [`sf-tool-notion`](#sf-tool-notion)       | Pages et bases d'un espace Notion               | Jeton d'intégration Notion    |
| [`sf-tool-figma`](#sf-tool-figma)         | Fichiers et métadonnées Figma                   | Jeton d'accès personnel Figma |

## Installer une skill d'outil

Pendant la création du projet :

```bash
sf new
# Lorsque le CLI le demande :
? Select advanced skills
→ [x] sf-tool-context7 [free, no credentials]
→ [x] sf-tool-atlassian
# [Les identifiants Atlassian sont demandés ici]
```

Plus tard :

```bash
sf update --add-modules sf-skill-atlassian \
  --atlassian-email you@example.com \
  --atlassian-api-token $ATLASSIAN_TOKEN \
  --atlassian-domain yourcompany.atlassian.net
```

`sf update` écrit le répertoire de la skill, le référence depuis les instructions du harness et enregistre les identifiants dans `~/.claude/credentials/atlassian/<account>.env` pour cette intégration.
Les secrets restent dans l'espace utilisateur, jamais dans le dépôt.

## Identifiants multi-comptes

Les skills authentifiées utilisent un **répertoire central d'identifiants** — `~/.claude/credentials/<tool>/<account>.env` — permettant de conserver plusieurs comptes côte à côte :

```
~/.claude/credentials/
├── atlassian/
│   ├── work.env           # work@company.com
│   ├── client-acme.env    # mission pour ACME
│   └── personal.env
├── notion/
│   └── personal.env
└── figma/
    └── work.env
```

Le `.saasfoundry.json` de chaque projet indique le compte actif pour chaque outil :

```jsonc
{
  "skillsAccounts": {
    "atlassian": "work",
    "notion": "personal",
    "figma": "work"
  }
}
```

### CLI `sf tools`

```bash
sf tools list                       # Skills installées et comptes utilisés
sf tools accounts atlassian         # Comptes Atlassian existants
sf tools add atlassian client-acme  # Enregistrer un compte et demander les identifiants
sf tools use atlassian client-acme  # Changer le compte du projet courant
sf tools current atlassian          # Afficher le compte Atlassian actif
```

Aucune manipulation du shell ni édition manuelle de fichiers `.env` : une commande suffit pour changer de contexte.

Consultez la [référence de `sf tools`](/fr/cli/sf-tools) pour la liste complète des options.

### Le fichier d'identifiants est une donnée

Les scripts Atlassian, Notion, Figma et Linear lisent ce fichier, ils ne l'exécutent jamais. Le jeton passe à `curl` par son entrée standard : il n'apparaît ni dans la liste des processus, ni sous
`bash -x`.

Écrivez un `NOM=valeur` par ligne, avec ou sans `export`. Les guillemets, les échappements par `\`, les commentaires et les espaces entre guillemets se lisent comme dans un shell. Ceci ne fonctionne
plus, si vous avez modifié un fichier à la main :

- `$NOM`, `$(commande)` et les accents graves sont pris tels qu'ils sont écrits. Pour prendre un jeton dans un gestionnaire de mots de passe, exportez la variable avant d'appeler le script et ne la
  mettez pas dans le fichier.
- Deux affectations sur une même ligne, ou une ligne qui finit par `;`, arrêtent le script avec un message qui nomme la variable.
- Seules les variables de l'outil lui-même (`ATLASSIAN_*`, `NOTION_API_*`, `FIGMA_API_TOKEN`, `LINEAR_*`) sont lues. Toute autre, comme `HTTPS_PROXY`, a sa place dans votre environnement.

### Les arguments sont des données

Les scripts Atlassian, Notion, Figma, Linear et Context7 envoient le texte que vous leur donnez tel quel : guillemets, barres obliques inverses, sauts de ligne, `$(commande)` et accents arrivent
inchangés à l'API, et rien de ce texte n'est exécuté. Votre propre shell lit toujours la ligne que vous tapez : mettez entre apostrophes un texte qui contient `$` ou des accents graves.

Un argument qui est lui-même du JSON (`jira edit`, ainsi que les propriétés, le schéma et le filtre du script Notion) doit être du JSON valide : sinon, le script s'arrête et n'envoie rien.

Jusqu'à la version 1.6.0, les scripts Atlassian, Figma et Context7 exécutaient comme du code Python un argument forgé. `sf update` les remplace. Si vous en avez modifié un, le nouveau script est à
côté du vôtre, sous le nom `<script>.saasfoundry.new` : fusionnez-le.

## `sf-tool-context7`

Cette skill fournit une documentation en temps réel, liée à une version précise, pour plus de 1 000 bibliothèques via l'[API publique Context7](https://context7.com). Elle ne demande **aucun
identifiant** ni compte, dans les limites du niveau anonyme.

Elle se déclenche sur des questions comme « how do I use `useEffect` in React 19? », « show me the Prisma driver-adapter setup » ou sur l'expression explicite « use context7 ».

**CLI** :

```bash
~/.claude/skills/sf-tool-context7/context7-cli.sh search "react"
~/.claude/skills/sf-tool-context7/context7-cli.sh docs reactjs/react.dev "useEffect"
~/.claude/skills/sf-tool-context7/context7-cli.sh docs prisma/prisma
```

Les identifiants de bibliothèques suivent la forme `owner/repo`, sans barre oblique initiale. En cas de doute, l'agent utilise d'abord `search`, puis `docs` avec l'identifiant résolu et une question
ciblée.

**Quand ne pas l'utiliser** : pour la syntaxe JavaScript ou TypeScript générale, le code interne du projet ou des API suffisamment stables pour ne pas nécessiter de nouvelle vérification, comme
`Array.prototype.map`.

## `sf-tool-atlassian`

Accès en lecture et en écriture à Jira et Confluence via leurs API REST. La skill se déclenche sur les URL `atlassian.net` et les mentions de Jira, Confluence, ticket, sprint, board, epic ou wiki.

**Commandes Jira** :

```bash
atlassian-cli.sh jira projects
atlassian-cli.sh jira issue SW-123
atlassian-cli.sh jira search "project = SW AND status = 'In Progress'"
atlassian-cli.sh jira create SW Task "Summary" --desc "Details"
atlassian-cli.sh jira transition SW-123 31
atlassian-cli.sh jira comment SW-123 "Ready for review"
atlassian-cli.sh jira worklog SW-123 2h
```

**Commandes Confluence** :

```bash
atlassian-cli.sh confluence spaces
atlassian-cli.sh confluence pages <SPACE_ID>
atlassian-cli.sh confluence page <PAGE_ID>
atlassian-cli.sh confluence search "text ~ 'keyword'"
atlassian-cli.sh confluence create <SPACE_ID> "Title" "<p>Body</p>"
```

**Identifiants nécessaires** :

```env
ATLASSIAN_EMAIL="you@example.com"
ATLASSIAN_API_TOKEN="ATATT..."
ATLASSIAN_SITE="yourcompany.atlassian.net"
ATLASSIAN_CLOUD_ID="00000000-0000-0000-0000-000000000000"
```

Créez le jeton API sur https://id.atlassian.com/manage-profile/security/api-tokens. `sf tools add atlassian <account>` écrit ces valeurs pour vous ([`sf tools`](/fr/cli/sf-tools#ce-qu-ecrit-add)).

**Point fort** : les équipes qui alternent plusieurs Jira clients peuvent changer d'identité avec `sf tools use atlassian <client>`, sans nouvelle connexion dans le navigateur.

Cette skill donne accès aux contenus Jira et Confluence. Cela ne signifie pas que Jira fournit aujourd'hui le même workflow V1 complet que GitHub Projects : l'adaptateur de suivi Jira reste
expérimental.

## `sf-tool-notion`

Accès aux pages, bases de données et commentaires d'un espace Notion. La skill se déclenche sur les URL `notion.so` et les mentions de Notion, workspace, page ou database.

Trois parcours courants :

- **lire une page** à partir d'une URL Notion ;
- **interroger une base** par propriété, filtre et lignes ;
- **créer une page**, par exemple pour préparer des notes de release depuis les commits d'un ticket.

**Identifiant nécessaire** :

```env
NOTION_API_TOKEN="secret_..."
```

Créez une intégration sur https://www.notion.so/my-integrations, puis partagez avec elle les pages ou bases ciblées.

**Attention** : les autorisations Notion sont explicites. Une intégration ne peut lire ou écrire que les pages qui lui ont été partagées. Une erreur « object not found » indique souvent un partage
manquant.

Notion est aussi le **backend SRS complet de la V1** : le même jeton alimente le [module SRS](/fr/modules/srs), qui stocke les hiérarchies Epic et FR. Les autres backends SRS ne doivent pas être
présentés comme livrés tant qu'ils ne le sont pas. Consultez le [cycle de vie SRS](/fr/srs/lifecycle) et le [parcours guidé](/fr/srs/walkthrough).

Le backend SRS Notion n'est pas un adaptateur complet de tableau de workflow : ces deux responsabilités restent distinctes.

## `sf-tool-figma`

Accès en lecture seule aux fichiers, frames et métadonnées Figma. La skill se déclenche sur les URL `figma.com/file/...`.

Usages courants :

- récupérer les dimensions, couleurs et textes d'une frame pour une implémentation React fidèle ;
- traduire l'auto-layout d'un composant en classes Tailwind ;
- extraire des design tokens pour une migration de design system.

**Identifiant nécessaire** :

```env
FIGMA_API_TOKEN="figd_..."
```

Créez le jeton dans Figma → Settings → Personal access tokens.

**Limite** : la skill est en lecture seule et ne modifie pas les fichiers Figma.

## Skills d'outils du workflow

Une skill de workflow est installée par projet, selon la configuration choisie :

| Outil de tableau | Skill                                | Authentification                   | Disponibilité                                     |
| ---------------- | ------------------------------------ | ---------------------------------- | ------------------------------------------------- |
| GitHub Projects  | `sf-tool-github-projects`            | `gh auth login` et droits Projects | Workflow V1 complet                               |
| Jira             | `sf-tool-jira`                       | Jeton API Atlassian                | [En partie](#ce-qui-marche-avec-jira-aujourd-hui) |
| Linear           | `sf-tool-linear`                     | Clé API Linear                     | Expérimental, pas encore sélectionnable           |
| Notion           | aucune variante workflow V1 complète | Jeton d'intégration Notion         | Backend SRS V1 complet, pas tracker de workflow   |

::: info Ce qui est livré aujourd'hui

`sf-tool-github-projects` est la référence complète du workflow V1. Les intégrations de contenu comme `sf-tool-atlassian` ou `sf-tool-notion` peuvent lire et écrire dans leurs services sans constituer
pour autant un adaptateur complet du workflow. Jira y crée des tickets et les fait avancer, jalons compris. Linear reste expérimental : son adaptateur ne déclare pas encore son
[contrat](/fr/workflow/github-integration#le-contrat-d-adaptateur), donc `sf workflow use` et `sf new --tracker` le refusent. Notion porte intégralement le SRS V1, pas le tableau de statuts.

:::

La skill du workflow constitue la plomberie utilisée par `sf-workflow` pour déplacer les tickets entre statuts, créer des sous-tickets, publier des plans de test et ouvrir les PR. Vous n'avez
généralement pas besoin de l'appeler directement : `sf-workflow` s'en charge.

Le CLI de `sf-tool-github-projects` reste utile à lire : il relie les sous-tickets natifs, signale chaque enfant dont le statut Projects n'est pas `Done` et fournit les données des garde-fous de
complétion et de l'agrégation des Epics.

Son `SKILL.md` reste une courte référence de commandes : le cycle de vie (les statuts, et qui sort une pull request du brouillon) appartient à `sf-workflow`, et le catalogue des labels à
`.claude/docs/github-labels.md`. Chaque fait a un seul propriétaire, comme le demande la [norme d'écriture](/fr/skills/creating-skills) à chaque skill.

Consultez l'[intégration GitHub](/fr/workflow/github-integration) pour comprendre les échanges avec Projects V2.

## Se connecter à Jira

L'adaptateur Jira se connecte à un projet Jira Cloud. Jira peut être l'outil de workflow d'un projet : [`sf workflow use`](/fr/cli/sf-workflow#configurer-un-projet-jira-use) le configure.

### Ce qui marche avec Jira aujourd'hui

Un ticket suit tout le workflow, de sa création à Done, avec les mêmes garde-fous que sur GitHub Projects. Le code reste sur GitHub.

| Ce que vous faites                                                                        | Avec Jira                                                                                                                                                           |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lire et lister les tickets, commenter, fixer la complexité                                | Marche : `status`, `next`, `get-ticket`, `list`, `comment`, `retag`                                                                                                 |
| Déplacer un ticket, avec ses garde-fous, et faire suivre son parent                       | Marche : `update-status`                                                                                                                                            |
| Ouvrir la pull request d'un ticket et la sortir du brouillon                              | Marche : `create-pr`, `ready-pr`                                                                                                                                    |
| Voir qu'un ticket a été déplacé à la main dans Jira                                       | Marche : `status` et `next` le disent                                                                                                                               |
| Créer un ticket, une sous-tâche ou un Epic                                                | Marche : `create-ticket`, `create-subtask`, `create-epic`. Voir [créer un ticket](#creer-un-ticket)                                                                 |
| Créer l'Epic et les Stories d'une version du SRS (`sf srs spawn`)                         | Marche, `--milestone` compris. Voir [les Stories du SRS](#les-stories-du-srs)                                                                                       |
| Mettre un ticket sous un Epic, ou l'en retirer                                            | Marche : `link-subtask`, `unlink-subtask`. Voir [le parent d'un ticket](#le-parent-d-un-ticket)                                                                     |
| Modifier le titre ou la description d'un ticket                                           | Marche : `edit-ticket`. Voir [modifier un ticket](#modifier-un-ticket)                                                                                              |
| Lire les versions du projet et leurs tickets ouverts                                      | Marche : `milestone list`, `show`, `scope`, `open-tickets`, `of`. Voir [lire les versions](#lire-les-versions)                                                      |
| Créer un jalon, y mettre un ticket, les lignes de version qui en attendent un             | Marche : `milestone create`, `assign`, `associate`, `readiness`, et `--milestone` à la création                                                                     |
| Réécrire une Story après la modification de sa FR (`sf srs resync-story`)                 | Marche. Une Story dont la description contient une image, une mention ou un panneau reçoit un commentaire à la place                                                |
| Les spikes : `create-ticket spike`, `spike`, `decide`                                     | Marche, dès que le projet a un type pour eux. Voir [les spikes dans Jira](#les-spikes-dans-jira)                                                                    |
| Déposer un blocage de dépendances partagé (`sf security ticket`), et suivre son correctif | Marche. Voir [ce qui change avec Jira](/fr/cli/sf-security#avec-jira)                                                                                               |
| Transformer un ticket en spike (`spike convert`)                                          | Pas encore : ouvrez un spike qui renvoie vers lui                                                                                                                   |
| Marquer un ticket `ui` et consigner la validation de sa maquette                          | Marche : `--ui`, `set-ui`, `clear-ui`, `record-ui-validation`. Voir [la maquette d'un ticket](#la-maquette-d-un-ticket)                                             |
| Créer un label (`label ensure`)                                                           | Marche : Jira crée un label quand un ticket le reçoit, donc la réponse est `already`                                                                                |
| Déplacer seul un ticket quand sa pull request sort du brouillon ou est fusionnée          | Marche une fois le job installé. Voir [les pull requests qui déplacent les tickets](#les-pull-requests-qui-deplacent-les-tickets). Sans lui, lancez `update-status` |

`workflow-cli.sh` refuse avec le code `2` une commande qui n'existe pas encore, nomme ce qui manque et n'envoie rien à Jira.

### Se connecter

```bash
sf tools add atlassian my-account   # le libellé du compte, jamais un e-mail
sf tools use jira my-account        # enregistre skillsAccounts.jira
.claude/skills/sf-tool-jira/jira-cli.sh whoami
```

`whoami` affiche le type de jeton, la provenance des identifiants et si le projet de `workflow.ticketKey.projectKey` est lisible. Il n'affiche ni site, ni e-mail, ni identifiant de compte, ni nom.
`jira-cli.sh credentials` dit seulement quelle source les porte et si elle est utilisable : il n'appelle rien et n'ouvre pas le trousseau. [`sf status`](/fr/cli/sf-status#configuration) indique la
même chose et, avec le réseau, lance `whoami` puis `verify`.

Le site, l'e-mail et le jeton restent hors du dépôt. La première de ces sources qui porte un jeton fournit l'ensemble :

1. L'environnement, par lequel la CI passe les secrets : `ATLASSIAN_SITE`, `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN`, et `ATLASSIAN_CLOUD_ID` pour un jeton avec portées.
2. Le trousseau du système : service `saasfoundry-jira`, compte `<account>`. Le secret est l'ensemble des lignes `CLÉ=VALEUR` d'une entrée, ou les mêmes noms sur une ligne JSON (le Trousseau d'accès
   de macOS n'accepte qu'une ligne).
3. L'entrée de `sf tools add atlassian`, refusée si son mode n'est pas 0600.
4. Un `.env` à la racine du projet, seulement si Git l'ignore.

Un jeton avec portées passe par la passerelle Atlassian (`api.atlassian.com`) avec le cloud id, et demande les portées `read:jira-user` et `read:jira-work`, et `write:jira-work` pour écrire. Un jeton
classique va sur `<name>.atlassian.net`. Le jeton n'est envoyé à aucun autre hôte, aucune redirection n'est suivie, et il n'apparaît jamais dans une ligne de commande ni dans la sortie.

Une requête à laquelle Jira répond 429 est renvoyée, jusqu'à 3 fois et 60 s au total. Un 503 est réessayé de la même façon pour une lecture ; une écriture n'est renvoyée que si Jira le demande avec
`Retry-After`, car elle a pu être appliquée. Une création, un déplacement et un commentaire ne sont jamais renvoyés après un 503. Une modification n'est envoyée qu'une fois, même après un 429 :
envoyée plus tard, elle pourrait remplacer ce qu'une personne a enregistré entre-temps.

### Vérifier le projet

`workflow.jira` de `.saasfoundry.json` dit quel statut et quel type de ticket Jira, par identifiant, correspondent à chacun de ceux du workflow.
[`sf workflow use`](/fr/cli/sf-workflow#configurer-un-projet-jira-use) l'écrit ; `sf workflow validate` en contrôle la forme. `jira-cli.sh verify` lit ensuite le projet Jira et dit s'il peut porter le
workflow. Elle n'écrit rien dans Jira.

```bash
.claude/skills/sf-tool-jira/jira-cli.sh describe   # les identifiants des types de tickets et des statuts, en JSON
.claude/skills/sf-tool-jira/jira-cli.sh verify     # ajoutez --json pour un rapport lisible par un programme
```

Les types logiques peuvent partager un type Jira, sauf trois : `sf-epic`, `sf-spike` et le type des sous-tâches ont chacun le leur. Un spike a ses propres règles (ni branche, ni revue), et s'il
partageait le type d'une story, il serait lu comme une story. Si le projet n'a pas de type disponible, laissez `sf-spike` hors de `workflow.jira.types` : `verify` avertit, rien d'autre ne change, et
aucun spike ne peut être créé dans Jira.

`describe` donne à chaque type de ticket son `translatedName`, le nom que Jira affiche, dans la langue où il l'affiche. Il aide à distinguer une story d'une tâche. `sf workflow use` propose un type du
même nom, ou de son nom français, que vous confirmez : rien d'autre ne le compare.

Le statut Done est celui du workflow qui s'appelle `Done`, ou le dernier si aucun ne porte ce nom. Il doit être dans la catégorie Terminé de Jira, et les statuts qui le précèdent ne doivent pas y
être. Un statut placé après lui, comme `Cancelled`, peut y être ou non.

`verify` contrôle les permissions du compte, les types de tickets et leur niveau, la présence de chaque statut associé dans le workflow de chaque type associé, l'existence d'une transition pour chaque
passage du workflow, le statut de départ, la catégorie Terminé, les champs obligatoires, les versions de correction et les colonnes du tableau. Chaque contrôle réussit, avertit ou échoue, et dit quoi
changer dans Jira. Une information que Jira refuse de donner n'est jamais une réussite. La commande sort avec `0` si aucun contrôle n'échoue, `2` si l'un d'eux échoue et `1` si elle n'a pas pu
s'exécuter.

Au sujet des versions, `verify` avertit aussi, sans échouer, quand :

- un ticket ouvert a plusieurs versions de correction non archivées, ou plusieurs qui le sont toutes. Il nomme 20 tickets au plus. Il lit les 1 000 premiers tickets ouverts qui ont une version de
  correction, et le dit quand il y en a d'autres ;
- dans un projet géré par l'entreprise, l'écran de création du type des sous-tâches n'a pas `fixVersions`. Un projet géré par l'équipe ne liste jamais ce champ et l'accepte : seule sa fonctionnalité
  Releases est contrôlée ;
- le compte n'a ni la permission **Administer projects**, ni **Administer Jira**. Il faut l'une des deux pour créer une version, lier sa page SRS et prendre acte de son travail encore ouvert.

`verify` n'active jamais la fonctionnalité Releases.

Elle demande plus d'accès que `whoami` :

- un compte qui n'administre pas le projet a besoin de la permission de projet **View (read-only) workflow** ;
- un jeton avec portées a aussi besoin de `read:workflow:jira` (en bêta chez Atlassian), et de `read:board-scope:jira-software`, `read:board-scope.admin:jira-software` et `read:project:jira` pour les
  colonnes du tableau. Sa portée d'écriture ne peut pas être lue sans écrire : `verify` avertit donc toujours à ce sujet.

### Ce que demande une création

[`sf workflow use <modèle> --create-project`](/fr/cli/sf-workflow#creer-le-projet-jira-use-create-project) crée le projet Jira d'un workflow, une fois que vous en avez tapé la clé dans votre terminal.
Ajoutez `--dry-run` pour vérifier que c'est possible et voir les appels qu'elle enverrait : elle ne fait alors que lire, et n'écrit rien dans Jira ni sur votre machine. Elle lance
`jira-cli.sh provision`, qui refuse de créer quoi que ce soit quand vous l'appelez vous-même.

Un nouveau projet prend une clé de 2 à 10 lettres majuscules et chiffres, et les statuts du modèle Solo ou du modèle d'équipe, dans leur ordre. Pour d'autres statuts, créez le projet vous-même dans
Jira, puis associez-le avec [`sf workflow use`](/fr/cli/sf-workflow#configurer-un-projet-jira-use).

Le nom prend 80 caractères au plus. Il peut contenir un point, comme `Node.js app`, mais ni URL, ni site Jira, ni e-mail, ni jeton.

Deux comptes interviennent, sur le même site Jira :

- **Le compte de mise en place**, nommé par `--account`, a besoin de la permission **Administer Jira**. Il est lu dans le trousseau du système ou dans son entrée, jamais dans l'environnement ni dans
  un `.env` : un jeton de tous les jours ne peut donc pas prendre sa place sans que vous le voyiez. Son jeton avec portées demande `read:jira-user`, `read:jira-work`, `manage:jira-project` et
  `manage:jira-configuration`.
- **Le compte de tous les jours**, `skillsAccounts.jira`, fait ensuite vivre le projet. Ce doit être un autre compte : la commande refuse le même libellé, et avertit si les deux portent le même jeton.

La commande se connecte avec les deux comptes, compare leurs sites, lit la permission du compte de mise en place, puis demande à Jira si la clé et le nom sont libres. Une clé peut être tenue par un
projet que vous ne voyez pas, par un projet renommé ou par un projet dans la corbeille. La commande sort avec `0` si une création pourrait commencer, `2` si quelque chose est refusé, en disant quoi
faire, et `1` si Jira n'a pas répondu. Jira ne peut pas juger les appels eux-mêmes avant que le projet existe.

### Lire et écrire le texte d'un ticket

```bash
.claude/skills/sf-tool-jira/jira-cli.sh get-ticket PROJ-12          # titre et description, en Markdown
.claude/skills/sf-tool-jira/jira-cli.sh get-ticket PROJ-12 --json   # et aussi l'état, les labels, le statut et tous les commentaires
.claude/skills/sf-tool-jira/jira-cli.sh comment PROJ-12 report.md   # ou - pour lire le texte sur l'entrée standard
.claude/skills/sf-tool-jira/jira-cli.sh normal-text report.md       # le texte tel que Jira le rendra ; - lit l'entrée standard
```

Vous écrivez en Markdown, et l'adaptateur convertit vers le format de Jira (ADF) et inversement. Les titres, les listes, le code, le gras et les liens `http`, `https` ou `mailto` gardent leur mise en
forme. Un tableau est un bloc de code dans Jira, et se relit comme le tableau que vous avez écrit. Tout le reste demeure du texte : `@nom` ne notifie personne. Ce qu'une autre personne a écrit dans
Jira se lit de la même façon : une mention donne `@someone`, un fichier donne `[attachment]`.

Certains textes reviennent écrits autrement : `* un` devient `- un`, une tabulation quatre espaces, `[adresse](adresse)` l'adresse seule, un lien vers un ticket Jira sa clé, un tableau dans un bloc de
code sans langage le tableau seul, un tableau indenté un tableau dans un bloc de code. `normal-text` affiche cette forme. Un programme qui doit reconnaître son propre texte plus tard écrit le texte
tel quel, et compare la forme normale des deux : la forme normale elle-même a perdu des liens. La commande ne demande aucun identifiant et n'appelle rien. Elle sort avec `2` quand le texte n'est pas
en UTF-8, ou dépasse 32 767 caractères une fois converti.

`get-ticket --json` donne tous les commentaires, ou sort avec `1` sans rien afficher. C'est le cas quand une page est illisible, ou quand un commentaire est supprimé pendant la lecture : relancez la
commande. Elle ne nomme jamais l'auteur d'un commentaire et dit seulement s'il compte : `authorAssociation` vaut `MEMBER` pour une personne qui a un compte Atlassian, `NONE` pour une application, un
client ou personne. Elle ne donne pas non plus l'adresse du ticket. Un statut que le workflow ne connaît pas donne `not mapped: <id>`, avec l'identifiant du statut Jira.

`comment` demande la permission _Add comments_, et la portée `write:jira-work` pour un jeton avec portées. Elle envoie un seul commentaire, jamais une mention, et ces cas diffèrent de GitHub :

| Ce qui arrive                                                              | Ce que fait la commande                                                                                                               |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Le texte converti dépasse 32 767 caractères                                | Elle envoie le texte entier dans un seul bloc de code, qui coûte moins, et le dit                                                     |
| Il est encore trop long                                                    | Elle sort avec `2` et n'envoie rien : raccourcissez-le, ou donnez le lien d'une page qui porte le détail                              |
| Il est vide, contient un NUL ou n'est pas en UTF-8                         | Elle sort avec `2` et n'envoie rien                                                                                                   |
| Le projet est un centre de services, ou d'un genre qu'elle ne connaît pas  | Elle sort avec `2` et n'envoie rien, car des clients pourraient lire le commentaire : écrivez-le vous-même dans Jira, en note interne |
| Jira le refuse                                                             | Elle sort avec `1`, et dit que rien n'a été enregistré et pourquoi                                                                    |
| La réponse de Jira est perdue (réseau, délai dépassé, 409, 5xx, un signal) | Elle sort avec `1`, et dit qu'elle ne sait pas. Elle ne renvoie jamais le commentaire : lisez le ticket avant de relancer la commande |

### Modifier un ticket

```bash
.claude/skills/sf-workflow/workflow-cli.sh edit-ticket PROJ-12 --title "Exporter une facture en PDF"
.claude/skills/sf-workflow/workflow-cli.sh edit-ticket PROJ-12 --body-file story.md   # ou - pour lire le texte sur l'entrée standard
```

Le nouveau texte remplace toute la description. La commande lit le ticket, envoie une seule modification, puis relit le ticket. Les parties que votre texte ne change pas restent telles que Jira les
garde, avec leurs liens et leurs couleurs. Il faut la permission _Edit issues_, et la portée `write:jira-work` pour un jeton avec portées.

| Ce qui arrive                                                                                                                                                                              | Ce que fait la commande                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| La description contient une image, un fichier, une mention, un panneau, un tableau fait dans Jira, une carte, un statut…                                                                   | Elle sort avec `2`, nomme ce qu'elle a trouvé et ne change rien : Markdown ne sait pas le dire, donc une réécriture le détruirait. Modifiez-la dans Jira, ou laissez un commentaire                                                           |
| Quelqu'un a tapé des marques de Markdown dans la description, dans Jira : une ligne de trois accents graves, ou des paragraphes qui commencent par `1.` et `2.`. Ou deux listes se suivent | Elle sort avec `2`, avec le motif `markdown`, et ne change rien : réécrit, le texte qui suit deviendrait du code, ou les paragraphes, ou les deux listes, une seule liste. Retirez ces marques dans Jira, ou mettez des mots entre les listes |
| Le texte est vide, n'est pas en UTF-8 ou dépasse 32 767 caractères une fois converti, ou le titre dépasse 255 caractères                                                                   | Elle sort avec `2`. Rien n'a été envoyé                                                                                                                                                                                                       |
| `--if-revision <revision>` est donné, et le ticket en a une autre                                                                                                                          | Elle sort avec `2` et ne change rien : une personne a modifié le ticket depuis que `get-ticket --json` a donné cette `revision`. Un commentaire ou un déplacement ne change pas la révision                                                   |
| `--check` est donné                                                                                                                                                                        | Elle fait toutes les vérifications, lecture du ticket comprise, et n'écrit rien. Une ligne `Loses: …` nomme ce que le nouveau texte ne pourrait pas garder                                                                                    |
| Le ticket contient déjà ce texte                                                                                                                                                           | Elle le dit et n'envoie rien                                                                                                                                                                                                                  |
| Le texte remplacé était en italique, en couleur, souligné ou centré, ou son lien mène à une adresse que le nouveau texte ne peut pas dire                                                  | Elle le réécrit, et dit ce qui est perdu. L'historique du ticket garde l'ancien texte                                                                                                                                                         |
| Jira refuse la modification, ou répond 429                                                                                                                                                 | Elle sort avec `1`, et dit que rien n'a été réécrit et pourquoi. Un 400 ou un 413 vient du texte : changez-le avant de réessayer                                                                                                              |
| La réponse de Jira est perdue (réseau, délai dépassé, 409, 5xx)                                                                                                                            | Elle ne la renvoie jamais. Elle lit le ticket : code `0` s'il contient le nouveau texte, sinon code `1`, qui dit que l'issue n'est pas connue                                                                                                 |

**Jira n'a pas de verrou.** On ne peut pas lui demander d'écrire seulement si rien n'a changé. Si une personne enregistre le même ticket dans l'instant entre la lecture et l'écriture, d'ordinaire
moins d'une seconde, son texte est remplacé et rien ne vous le dit. L'historique du ticket dans Jira le garde.

Un lien vers un ticket est rendu sous la forme `[son texte](PROJ-7)` : le site n'est pas affiché. Laissez-le ainsi dans votre texte, ici, dans un nouveau ticket ou dans un commentaire : il est envoyé
comme un lien vers ce ticket. La clé seule, `PROJ-7`, reste du texte simple.

`get-ticket --json` liste dans `bodyLocked` ce qui empêche une modification, et n'a pas ce champ quand rien ne l'empêche.

### Les spikes dans Jira

Un [spike](/fr/workflow/github-integration#les-spikes-le-type-sf-spike) fonctionne comme sur GitHub, de sa création à sa décision et à sa reprise. Trois points sont propres à Jira :

- **Fermer, c'est passer à Done.** La raison (terminé, ou non prévu) est gardée avec le dernier déplacement contrôlé, dans une propriété du ticket que Jira n'affiche pas. La résolution de Jira n'est
  pas écrite.
- **Une fermeture peut passer par d'autres statuts.** Quand le workflow de Jira n'a pas de transition entre le statut du spike et Done, la commande passe par In progress et le dit. Une reprise fait de
  même.
- **Une révision compte quand son auteur a un compte Atlassian.** Celle qu'une application, un client d'un centre de services ou un visiteur anonyme a écrite est laissée de côté. Quand l'un d'eux
  modifie une révision écrite par une personne, les commandes s'arrêtent et nomment le commentaire : une personne de l'équipe remet ce qui a changé et l'enregistre.
- **`spike search` peut manquer un spike qu'un collègue vient de créer**, car la recherche de Jira peut avoir du retard, de quelques secondes à quelques minutes. Les spikes que ce clone a créés dans
  la dernière heure sont toujours trouvés. Avant d'ouvrir un spike pour une idée, demandez à l'équipe, ou relancez la recherche quelques minutes plus tard.

N'importe qui peut taper des mots dans un commentaire ou une description, dans l'éditeur de Jira. Si cela touche la ligne qui ouvre une révision, les premières lignes de sa décision, ou la ligne qui
relie un ticket à son spike, les commandes s'arrêtent et disent quelle ligne remettre. Elles ne la prennent jamais pour une autre décision, et ne créent pas de second ticket. Un retour à la ligne ou
du gras dans cette dernière ligne ne change rien : le ticket est toujours reconnu.

Le titre d'un ticket contient 255 caractères, un de moins que sur GitHub.

### Lister les tickets

```bash
.claude/skills/sf-tool-jira/jira-cli.sh list "In progress"                  # les tickets du projet ; sans statut, tous
.claude/skills/sf-tool-jira/jira-cli.sh list-incomplete-children PROJ-4     # les enfants d'un ticket qui ne sont pas terminés, en JSON
```

Un enfant est terminé quand son statut est dans la catégorie Terminé de Jira, quel que soit son nom : un ticket en `Cancelled` compte comme terminé si vous avez mis ce statut dans la catégorie. Un
enfant d'un autre projet compte aussi, sous sa propre clé.

La recherche de Jira peut avoir du retard, de quelques secondes à quelques minutes. `list` montre ce qu'elle contient. `list-incomplete-children` demande à Jira de relire chaque enfant : un ticket qui
vient d'être terminé ou rouvert est donc juste. Elle compte aussi les tickets que ce clone a créés dans la dernière heure. Un cas demeure : un ticket qui vient d'être déplacé sous un Epic, ou d'y être
créé par quelqu'un d'autre, peut manquer à la liste. Attendez donc quelques minutes avant de fermer cet Epic ou son dernier ticket ouvert.

Jira cache aussi les tickets que le compte ne peut pas voir : donnez au compte du jeton le droit de parcourir tout le projet. Une sous-tâche qu'il ne peut pas lire peut encore être nommée par son
parent. Elle reste alors dans la liste, avec le statut que donne le parent, jusqu'à ce qu'elle soit terminée. Un enfant ouvert dans un projet archivé n'est pas listé et ne retient pas son parent, car
la recherche de Jira laisse de côté les projets archivés.

Quand une page de la recherche ne peut pas être lue en entier, les deux commandes sortent avec `1` et n'affichent aucune liste, pas même la partie déjà lue. Elles s'arrêtent après 50 pages, soit
environ 5 000 tickets : donnez un statut à `list` dans un projet plus grand.

### Lire les versions

Un jalon est une version du projet Jira, et un ticket en fait partie par sa version de correction.

```bash
.claude/skills/sf-workflow/workflow-cli.sh milestone list                    # les versions ouvertes ; --state closed ou all, --json
.claude/skills/sf-workflow/workflow-cli.sh milestone show v1.6.0             # état, avancement, date, description
.claude/skills/sf-workflow/workflow-cli.sh milestone scope v1.6.0            # tous les tickets, ouverts ou fermés
.claude/skills/sf-workflow/workflow-cli.sh milestone open-tickets v1.6.0     # les tickets qui ne sont pas terminés ; --json
.claude/skills/sf-workflow/workflow-cli.sh milestone of PROJ-12              # la version d'un ticket, et rien s'il n'en a pas
.claude/skills/sf-workflow/workflow-cli.sh milestone create v1.6.0           # --description, --due, --version <page>
.claude/skills/sf-workflow/workflow-cli.sh milestone assign PROJ-12 v1.6.0   # remplace la version qu'il a
```

`create`, `associate` et `readiness --acknowledge` demandent la permission _Administer projects_, ou _Administer Jira_, et la portée `manage:jira-project` pour un jeton avec portées. Les pages SRS et
les accords donnés sont gardés dans une propriété du projet, que Jira n'affiche nulle part. Une version se publie et s'archive dans Jira.

Une version est ouverte tant qu'elle n'est ni publiée ni archivée. Un ticket est ouvert tant que son statut est hors de la catégorie Terminé, quelle que soit sa résolution. Écrivez un nom comme dans
Jira, majuscules comprises.

**Une version par ticket.** `milestone of` sort avec `2` et les nomme quand un ticket en a plusieurs : gardez-en une dans Jira. Une version archivée ne compte pas à côté d'une autre, car Jira la
laisse sur le ticket tant qu'elle est archivée.

**`open-tickets` donne toute la liste, ou aucune.** La recherche de Jira peut avoir du retard : chaque ticket est donc relu, de même que chaque ticket que ce clone a créé dans la dernière heure. La
commande demande ensuite à Jira combien de tickets contient la version. S'il en compte plus qu'elle n'en a trouvé, elle sort avec `1` et n'affiche aucune liste : un ticket vient d'être ajouté, ou
votre compte ne peut pas le voir. Réessayez une minute plus tard, puis utilisez un compte qui voit tout le projet. Elle attend aussi, jusqu'à 15 minutes, tant qu'un ticket envoyé par ce clone existe
peut-être et n'a pas été retrouvé.

**Ce qu'elle peut manquer.** Seul ce nombre signale un ticket que quelqu'un vient de mettre dans la version depuis une autre machine, ou dans Jira. Si le nombre a lui aussi du retard, le ticket peut
manquer pendant quelques minutes, sans avertissement. Avant de publier une version, attendez quelques minutes après la dernière modification et relancez la commande. L'avancement qu'affichent `list`
et `show` est ce que Jira compte, et peut aussi avoir du retard.

### Créer un ticket

```bash
.claude/skills/sf-workflow/workflow-cli.sh create-epic "Billing - v1.0.0"
.claude/skills/sf-workflow/workflow-cli.sh create-ticket story "Export an invoice" --body-file story.md --complexity low
.claude/skills/sf-workflow/workflow-cli.sh create-subtask PROJ-4 "Add the export button" --type task
```

Les règles de `workflow-cli.sh` passent d'abord, comme sur GitHub : `jira-cli.sh` appelée seule refuse donc, avec le code `2`. Le compte a besoin de la permission _Create issues_, et de la portée
`write:jira-work` pour un jeton avec portées. Le type Jira d'un enfant dépend de son parent, lu par les identifiants de `workflow.jira` :

| Le parent est                        | Le nouveau ticket est                                                |
| ------------------------------------ | -------------------------------------------------------------------- |
| Un Epic                              | Un ticket du type demandé                                            |
| Une story, une tâche ou une anomalie | Une sous-tâche Jira, qui garde le type demandé dans une propriété    |
| Une sous-tâche                       | Refusé avec le code `2` : une sous-tâche n'a pas d'enfants dans Jira |
| D'un type absent de `workflow.jira`  | Refusé avec le code `2`, avec l'identifiant de ce type               |

L'adaptateur envoie le ticket une seule fois, avec deux propriétés : `sf` (son type, et un nombre aléatoire) et `sf.workflow` (son premier statut, enregistré comme pour un déplacement). Il affiche la
clé dès que Jira la donne, puis relit le ticket.

| Ce qui arrive                                                                                                       | Ce que fait la commande                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Le titre est vide ou dépasse 255 caractères, le texte converti dépasse 32 767 caractères, un type n'est pas associé | Elle sort avec `2`. Rien n'a été envoyé                                                                                                  |
| `--milestone` ou `--ui` pour un Epic                                                                                | Elle sort avec `2` : mettez l'Epic dans un jalon une fois créé, avec `milestone assign`. Un Epic ne passe pas en revue                   |
| `--milestone` ne nomme aucune version du projet, ou une version archivée                                            | Elle sort avec `2`. Rien n'a été créé                                                                                                    |
| Le parent est introuvable, ou la commande est mal écrite                                                            | Elle sort avec `1`. Rien n'a été créé                                                                                                    |
| Jira le refuse, pour un champ que le projet exige par exemple                                                       | Elle sort avec `1`, nomme les champs, et dit que rien n'a été créé                                                                       |
| La réponse de Jira est perdue (réseau, délai dépassé, 409, 5xx)                                                     | Elle ne renvoie jamais le ticket. Elle le cherche par son nombre aléatoire pendant environ 30 secondes, et continue quand elle le trouve |
| Le ticket n'est pas trouvé non plus                                                                                 | Elle sort avec `1`, sans clé : un ticket existe peut-être. Cherchez-le dans Jira avant de relancer la commande                           |
| La commande est interrompue                                                                                         | Elle sort avec `1` : avec la clé si la réponse de Jira est arrivée, et sans clé si elle est perdue, car un ticket existe alors peut-être |
| Le ticket existe mais n'est pas complet                                                                             | Elle sort avec `1`, avec la clé du ticket, ce qui ne va pas, et la commande qui le termine. Ne le créez pas une seconde fois             |

La clé et l'identifiant de chaque ticket sont notés dans `.git/saasfoundry/jira-created`, pour tous les worktrees du clone, et comptent pendant une heure, car la recherche de Jira ne connaît pas tout
de suite un nouveau ticket. Le fichier ne contient ni site, ni compte, ni titre. S'il ne peut pas être écrit, la création le dit : regardez dans Jira avant de fermer le parent de ce ticket. S'il ne
peut pas être lu, si Git n'ouvre pas le clone, ou si une ligne n'est pas `<id> <clé> <heure>`, `list-incomplete-children` sort avec `1` et dit quoi faire : le parent reste donc ouvert. Un ticket créé
dans un autre clone, ou à la main dans Jira, n'est pas dans ce fichier : pendant quelques minutes, la recherche peut le manquer. Regardez donc dans Jira avant de fermer son parent. Il en va de même
pour un ticket de ce clone si l'horloge a été avancée de plus d'une heure après sa création : sa ligne paraît alors ancienne, et rien ne le signale.

`add-to-project` ne change rien : un ticket Jira est toujours dans son projet. Elle affiche le statut du ticket.

### La maquette d'un ticket

[Le garde-fou de maquette UI](/fr/guide/workflow-system#le-garde-fou-de-maquette-ui) fonctionne comme avec GitHub : `create-ticket … --ui` ou `set-ui` pose le label `ui`, et `update-status` refuse
l'entrée du ticket en revue tant que la validation de sa maquette n'est pas consignée.

```bash
.claude/skills/sf-workflow/workflow-cli.sh set-ui PROJ-12
.claude/skills/sf-workflow/workflow-cli.sh record-ui-validation PROJ-12 --mockup docs/mockups/login.html --approved-by "Ada Lovelace"
```

- **Le marqueur.** Pour Jira, `ui`, `UI` et `Ui` sont trois labels. Chacun est le marqueur, et `clear-ui` les retire tous.
- **L'enregistrement** est la propriété `sf.ui-validation` du ticket, que Jira n'affiche pas sur sa page. Un commentaire montre les mêmes informations aux personnes, et le garde-fou ne le lit jamais :
  modifier ou supprimer ce commentaire ne change rien. Le dernier enregistrement remplace le précédent.
- **En cas d'échec.** L'enregistrement est écrit et relu d'abord, puis le commentaire est envoyé. Sans enregistrement confirmé, la commande sort avec `1` et n'envoie aucun commentaire : relancez-la.
  Avec un enregistrement mais sans commentaire confirmé, elle sort avec `0` et vous donne le texte à ajouter à la main.
- **Un projet de centre de services** ne reçoit aucun enregistrement, avec le code `2`, car des clients pourraient lire le commentaire.
- **Une propriété illisible**, ou à laquelle il manque un champ, garde le ticket hors de la revue. Consignez la validation une nouvelle fois.

Toute personne qui peut modifier un ticket dans Jira peut aussi écrire cette propriété, de même que toute personne qui peut commenter une issue GitHub peut écrire le commentaire que le garde-fou y
lit.

`workflow-cli.sh label ensure <label>` ne crée rien : elle répond `already`, et sort avec `2` pour un label que Jira ne peut pas contenir, avec une espace ou plus de 255 caractères.

### Les Stories du SRS

`sf srs spawn` fonctionne comme avec GitHub : la commande crée l'Epic d'une version et une Story par FR, et une seconde exécution ne crée que ce qui manque. Avant de créer quoi que ce soit, elle
convertit chaque texte pour Jira. Un texte que Jira ne peut pas contenir arrête l'exécution avec le code `2`, et la FR est nommée.

**Aucun ticket n'est créé deux fois**, même si la première exécution a été interrompue ou si une réponse s'est perdue. La recherche de Jira ne connaît un nouveau ticket qu'après un certain temps. Le
clone garde donc deux notes dans `.git/saasfoundry` : les tickets qu'il a créés (`jira-created`), et ceux qu'il a envoyés sans recevoir de réponse (`jira-sent`, un fichier pour chacun, qui ne contient
que l'heure).

| Ce qui arrive                                                                | Ce que fait `spawn`                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Une Story existe et la recherche ne la montre pas encore                     | Elle la trouve grâce à la note, et la réutilise                                                                                                                                                                         |
| Jira n'a jamais dit s'il a créé un ticket, et la recherche ne le montre pas  | Elle sort avec `10` et ne crée rien. Relancez-la quelques minutes plus tard. Vous pouvez supprimer le fichier que nomme le message dès qu'une recherche dans Jira montre le ticket, ou si le ticket n'est pas dans Jira |
| La même chose, 14 minutes après l'envoi du ticket                            | Elle se fie à la recherche                                                                                                                                                                                              |
| Une FR a changé d'identifiant depuis la création de sa Story                 | Elle trouve la Story par son Epic, qui contient le lien de la page de la FR, et la réutilise                                                                                                                            |
| Une Story existante n'a pas de label de complexité, et sa FR donne un niveau | Elle la nomme à la fin, avec la commande qui pose le label. Elle n'écrit rien                                                                                                                                           |
| Une page de la recherche échoue, ou Jira donne un ticket incomplet           | Elle sort avec `10` et ne crée rien                                                                                                                                                                                     |
| Une Story n'a pas de parent                                                  | Elle la rattache à l'Epic                                                                                                                                                                                               |
| Une Story dépend d'un autre Epic                                             | Elle sort avec `10` et la nomme. La Story n'est jamais déplacée                                                                                                                                                         |

Ces notes appartiennent à un seul clone. Si quelqu'un génère la même version depuis un autre clone, ou crée ses Stories à la main, attendez quelques minutes avant de la générer. Une Story sans Epic
dont la FR a changé d'identifiant n'est pas trouvée : mettez-la d'abord sous son Epic. Pour l'instant, un doublon fermé dans Jira compte encore comme un ticket de sa FR : supprimez-le, ou retirez de
son texte la page de la FR.

### Le parent d'un ticket

`workflow-cli.sh link-subtask <epic> <ticket>` met un ticket existant sous un Epic, et `workflow-cli.sh unlink-subtask <epic> <ticket>` l'en retire. Chacune lit le ticket, envoie une seule
modification et relit le ticket. Il faut la permission _Edit issues_.

| Ce qui arrive                                                   | Ce que fait la commande                                                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Le ticket est déjà là où vous le demandez                       | Elle le dit et n'envoie rien                                                                                                                                       |
| Le ticket est sous un autre Epic                                | Elle sort avec `2` et nomme cet Epic, avec les deux commandes qui déplacent le ticket si le nouveau parent peut le recevoir. Elle ne le déplace jamais d'elle-même |
| Le parent n'est pas un Epic                                     | Elle sort avec `2` : Jira ne met un ticket existant que sous un Epic. `create-subtask` crée une sous-tâche                                                         |
| Le parent n'existe pas                                          | Elle sort avec `1`, comme pour tout ticket impossible à lire, et ne change rien                                                                                    |
| Le ticket est une sous-tâche                                    | Elle sort avec `2` : Jira ne garde aucune sous-tâche sans parent. Déplacez-la dans Jira                                                                            |
| Jira refuse la modification                                     | Elle sort avec `1`, nomme le ticket, dit pourquoi, et donne la commande qui termine                                                                                |
| La réponse de Jira est perdue (réseau, délai dépassé, 409, 5xx) | Elle relit le ticket, ce qui dit si la modification est faite. La même commande peut être relancée sans risque                                                     |

### Déplacer un ticket

Un déplacement passe par `workflow-cli.sh update-status`, qui exécute d'abord les garde-fous. Appelée seule, `jira-cli.sh update-status` refuse, avec le code `2`, et donne la commande à lancer. Il
faut les permissions _Transition issues_ et _Edit issues_, et la portée `write:jira-work` pour un jeton avec portées.

L'adaptateur lit le ticket, envoie une seule transition, relit le ticket, et dit seulement alors que le déplacement est fait. Il l'enregistre dans une propriété du ticket Jira, `sf.workflow` : le
statut, la date et `workflow-cli`. Un ticket dont le statut n'est pas celui enregistré a été déplacé hors du workflow, à la main sur le tableau ou par une automatisation. Un déplacement manuel
continue alors avec un avis, puisque les garde-fous ont été exécutés ; celui que fait la synchronisation d'une pull request est refusé. Pour accepter le statut d'un ticket, lancez `update-status` vers
ce même statut : rien ne bouge, et l'enregistrement est écrit.

Toute personne qui peut modifier le ticket peut modifier cette propriété. Elle révèle les accidents et les automatisations ; elle n'arrête pas quelqu'un qui veut la falsifier.

| Ce qui arrive                                                          | Ce que fait la commande                                                                                                                         |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Plusieurs transitions mènent au statut                                 | Elle en prend une qui ne demande aucun champ, le plus petit identifiant d'abord                                                                 |
| Toutes demandent un champ, une résolution par exemple                  | Elle n'envoie rien et nomme les champs. Elle n'invente jamais de valeur : remplissez le champ dans Jira, ou retirez-le de l'écran de transition |
| Aucune transition n'y mène                                             | Elle n'envoie rien. Le workflow du projet n'en a pas, ou le compte ne peut pas déplacer de ticket : lancez `verify`                             |
| Jira refuse le déplacement                                             | Elle dit que rien n'a bougé, et pourquoi                                                                                                        |
| La réponse de Jira est perdue (réseau, délai dépassé, 409, 5xx)        | Elle ne renvoie jamais le déplacement. Elle relit le ticket ; s'il est ailleurs, elle dit que le sort du déplacement n'est pas connu            |
| Une autre personne ou une automatisation déplace le ticket entre-temps | Elle sort avec `1` et n'enregistre rien                                                                                                         |
| Le déplacement est fait et son enregistrement ne l'est pas             | Elle sort avec `1`. La même commande, relancée, écrit seulement l'enregistrement                                                                |

Une erreur dit d'abord ce qu'il est advenu du ticket, puis pourquoi, puis la commande à lancer. La relancer est sans risque : elle commence par lire le ticket. Si Jira refuse l'enregistrement à chaque
fois (403), il manque la permission _Edit issues_ au compte, ou le statut interdit toute modification (sa propriété de workflow `jira.issue.editable`) : le ticket est bien là où vous l'avez déplacé,
et il apparaît comme déplacé hors du workflow tant que ce n'est pas corrigé dans Jira.

### Les pull requests qui déplacent les tickets

Un job sur GitHub peut déplacer le ticket à votre place : vers In review quand sa pull request sort du brouillon, vers Done quand elle est fusionnée. Il lance `workflow-cli.sh sync-pr-review`, donc
les garde-fous s'exécutent aussi. Il n'est installé que si vous le demandez, car il lui faut un jeton Jira dans les secrets de GitHub.

::: warning Toute personne qui peut pousser une branche peut lire ce jeton

GitHub donne à [toute personne qui a un accès en écriture au dépôt](https://docs.github.com/en/actions/reference/security/secure-use) la lecture des secrets de ses Actions : une branche avec un
workflow modifié suffit. GitHub masque un secret dans les journaux, mais ne le garantit pas. N'installez le job que si vous donneriez ce jeton à toutes les personnes qui peuvent pousser.

:::

**Pour l'installer**, lancez `sf workflow use <modèle>` dans un terminal et répondez à la question qui la termine, ou ajoutez [`--pr-listener`](/fr/cli/sf-workflow#le-job-qui-suit-les-pull-requests).
Puis, dans chaque dépôt qui a reçu `.github/workflows/pr-review-sync.yml` :

1. **Prenez le bon jeton.** Créez un [jeton API avec portées](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/) pour Jira : `read:jira-user`,
   `read:jira-work` et `write:jira-work`, et aucune autre. Créez-le avec un compte fait pour cela, qui ne peut parcourir, modifier et déplacer que les tickets de ce projet : un jeton peut ce que peut
   son compte. Un jeton classique ouvre tout ce que son propriétaire peut faire dans Jira et Confluence : évitez-le. Un
   [compte de service](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/) peut aussi porter un jeton avec portées ; nous n'en avons pas essayé ici.
2. **Enregistrez les secrets.** Chaque commande demande la valeur. Ne tapez jamais un jeton dans une ligne de commande : l'historique du shell le garde.

   ```bash
   gh secret set ATLASSIAN_EMAIL
   gh secret set ATLASSIAN_API_TOKEN
   ```

   Pour un jeton avec portées :

   ```bash
   gh secret set ATLASSIAN_CLOUD_ID
   ```

   Pour un jeton classique, le site au lieu du cloud id, par exemple `your-domain.atlassian.net` :

   ```bash
   gh secret set ATLASSIAN_SITE
   ```

3. **Commitez le fichier** et amenez-le sur la branche que visent vos pull requests.
4. **Notez la fin du jeton.** Il dure un an au plus. Atlassian révoque aussi un jeton personnel
   [qui ne sert pas pendant 90 jours](https://support.atlassian.com/atlassian-account/docs/what-happens-to-inactive-api-tokens/). Créez-en un nouveau, puis enregistrez de nouveau le secret.

Les secrets n'arrivent qu'à l'étape qui déplace le ticket. Le jeton GitHub de ce job ne fait que lire. Le job n'affiche ni secret, ni titre de ticket.

**Ce qu'il faut couper dans Jira.** Deux robots ne doivent pas déplacer le même ticket. Cherchez ces trois-là, et coupez ceux qui changent un statut :

- **Une règle d'automatisation** (ou un flux) lancée par [une pull request, une branche ou un commit](https://support.atlassian.com/cloud-automation/docs/jira-automation-triggers/). Désactivez-la dans
  la liste des règles.
- **Un déclencheur sur une transition** du workflow, comme « Pull request merged ». Il n'existe que dans les
  [projets gérés par l'entreprise](https://support.atlassian.com/jira-cloud-administration/docs/configure-workflow-triggers/), et
  [ignore les conditions et les permissions](https://support.atlassian.com/jira-cloud-administration/docs/understand-workflow-triggers/) de la transition.
- **[Les Smart Commits](https://support.atlassian.com/jira-software-cloud/docs/process-issues-with-smart-commits/)** : `PROJ-12 #done` dans un message de commit déplace le ticket. C'est
  [une option de chaque dépôt relié](https://support.atlassian.com/jira-cloud-administration/docs/enable-smart-commits/).

Nous avons lu cela dans les pages d'Atlassian, sans l'essayer. Le signe à chercher est toujours le même : un ticket qui a bougé sans enregistrement du workflow. Le job refuse alors de le déplacer et
nomme les deux statuts. Coupez ce qui l'a déplacé, puis faites ce que l'exécution affiche : cela dépend de l'endroit où en était le ticket dans le workflow. Un ticket envoyé en Done avant ses tests
revient en arrière, et suit le workflow.

| L'exécution dit                                      | Que faire                                                                                                                                 |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| These Actions secrets are not set                    | Enregistrez ceux qu'elle nomme, puis relancez le job                                                                                      |
| Le jeton a expiré ou il lui manque une portée (401)  | Il est arrivé à sa fin, a été révoqué, n'a pas les trois portées ou ne va pas avec l'e-mail. Créez-en un, enregistrez le secret, relancez |
| Jira refuse le déplacement ou l'enregistrement (403) | Donnez au compte les permissions d'[un déplacement](#deplacer-un-ticket). Un jeton avec portées a besoin de `write:jira-work`             |
| Le ticket a été déplacé hors du workflow             | Voir ci-dessus                                                                                                                            |
| Rien : il n'y a pas d'exécution                      | La pull request a un conflit, ou le fichier n'est pas sur la branche qu'elle vise                                                         |
| Le job est ignoré (_skipped_)                        | La pull request est un brouillon, vient d'un fork ou de Dependabot, qui n'ont aucun secret, ou a été fermée sans fusion                   |
| Jira n'a pas pu être joint, ou le job a renoncé      | Regardez le ticket dans Jira, puis relancez le job                                                                                        |
| No verified closing association                      | Écrivez `Resolves PROJ-12`, seul sur sa ligne, dans le texte de la pull request, puis relancez le job                                     |
| La branche ne nomme pas un seul ticket               | Déplacez le ticket vous-même : le job le trouve par le nom de la branche                                                                  |
| Des enfants ne sont pas Done                         | Terminez-les, puis relancez le job                                                                                                        |
| Aucune transition, ou une qui demande un champ       | Lancez `jira-cli.sh verify`, corrigez le workflow dans Jira, puis relancez le job                                                         |
| Jira n'a pas confirmé l'enregistrement               | Lancez sur votre machine la commande que donne le message : elle écrit seulement l'enregistrement. Le job, lui, refuserait le ticket      |
| Vert, `Part of PROJ-12`                              | Rien : cette pull request livre une partie du ticket, qui reste où il est                                                                 |
| Vert, le ticket n'est pas In review                  | Rien n'a bougé, car une fusion ne remplace pas la revue. La suite est votre décision                                                      |
| Vert, l'Epic n'a pas pu suivre                       | Le ticket est Done et son Epic ne l'est pas. Lancez `workflow-cli.sh update-status <epic> "Done"`                                         |

Les lignes d'une exécution en échec disent ce qu'est devenu le ticket et ce qu'il faut faire. Suivez-les, puis relancez le job. Ce tableau vient du code du job et de ses tests : aucune pull request
d'un vrai projet n'y est encore passée.

**Pour vous passer d'un jeton Jira dans GitHub**, supprimez le fichier : aucune commande ne le remet. Lancez ensuite `workflow-cli.sh update-status <ticket> "In review"` une fois la pull request
sortie du brouillon, et `workflow-cli.sh update-status <ticket> "Done"` après la fusion. Supprimez les secrets, et révoquez le jeton chez Atlassian.

### Les labels de complexité

Jira refuse un label qui contient une espace : `complexity: medium` est donc stocké sous la forme `complexity:medium`, et lu quelle que soit la casse. `workflow-cli.sh retag` retire et ajoute ces
labels par leur nom, et n'envoie jamais la liste entière : un label ajouté par quelqu'un au même moment est conservé.

Dans un projet associé au workflow, `complexity:bug`, `complexity:low`, `complexity:medium` et `complexity:complex` appartiennent au workflow. Si le projet utilise déjà l'un d'eux pour autre chose,
renommez-le d'abord. Les autres labels, `complexity:high` compris, ne sont jamais modifiés.

### Venir du premier script Jira

L'ancien `jira-cli.sh` lisait ses secrets dans `~/.claude/credentials/jira/` et dans `.claude/skills/sf-tool-jira/.env`. Ni l'un ni l'autre n'est plus lu : une fois que `whoami` répond depuis la
nouvelle source, supprimez les deux. `sf tools add` ne pouvait pas configurer ses commandes (`create-subtask`, `update-status`, `transition`, `status`, `list`). `workflow-cli.sh` refuse un adaptateur
de cette époque tant que `sf update` ne l'a pas mis à jour. Toutes ont été réécrites, sauf `transition`, qui est retirée et indique ce qui la remplace.

## Mettre à niveau les skills d'outils

Les skills d'outils participent à la fusion à trois voies de `sf update`, décrite dans le guide de [mise à jour des projets](/fr/guide/updating-projects). Si une skill amont évolue sans
personnalisation locale de son script, `sf update` applique automatiquement la nouvelle version. En présence d'une personnalisation — par exemple une commande `jira-epic` propre à l'entreprise — la
mise à jour arrive dans un fichier latéral `.saasfoundry.new` à examiner et fusionner manuellement.

**Ce que `sf update` ne modifie jamais** :

- vos identifiants dans `~/.claude/credentials/` ;
- le compte actif enregistré sous `.saasfoundry.json → skillsAccounts`.

Une mise à niveau ne peut donc pas effacer les identifiants. Au pire, elle produit un conflit à réconcilier sur un script CLI.

## Étapes suivantes

- [Créer des skills](/fr/skills/creating-skills) — construire une intégration personnalisée
- [Référence de `sf tools`](/fr/cli/sf-tools) — gérer les comptes
- [Référence de `sf skill`](/fr/cli/sf-skill) — gérer le cycle de vie des skills
