# Changelog

Toutes les évolutions notables de SaaSFoundryAI sont consignées ici.

Le format suit [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) et le projet applique le [versionnage sémantique](https://semver.org/lang/fr/).

## [Non publié]

## [1.6.0] - 2026-12-31

Jira rejoint GitHub Projects parmi les tableaux sur lesquels le workflow tourne. Les idées reçoivent leur propre ticket avant de devenir une spécification, les versions peuvent vivre sur des lignes de
branches, le projet déclare où tourne sa CI, et le routage des modèles suit la dernière version de chaque famille.

### Ajouts

- **Jira Cloud comme outil de tickets.**
  - `sf workflow use` associe un projet Jira existant, statuts et types de tickets compris, `verify` contrôle cette association, et les clés de tickets comme `PROJ-12` fonctionnent dans les branches,
    les commits et les pull requests ([#1575](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1575), [#1576](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1576),
    [#1577](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1577)).
  - Les tickets, les sous-tâches, les Epics, les spikes et les tickets de blocage de dépendance sont créés, déplacés et fermés sur Jira avec les mêmes garde-fous que sur GitHub
    ([#1578](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1578), [#1579](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1579)).
  - Les versions de livraison sont les « Fix versions » de Jira, et le contrôle des maquettes fonctionne sur Jira ([#1580](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1580)).
  - `sf workflow use --create-project` crée et configure un projet Jira. Seule une personne devant un terminal peut le lancer ([#1581](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1581)).
  - Un workflow GitHub facultatif déplace le ticket Jira quand sa pull request est relue puis mergée. L'installation demande d'abord l'accord et dit ce qu'expose le jeton placé dans les secrets du
    dépôt ([#1582](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1582)). Il est testé sur une simulation de Jira ; aucune vraie pull request n'y est encore passée.
- **Spikes.** Une idée ouvre un spike, qui garde la trace de sa réflexion. Le spike devient ensuite une spécification, reçoit une réponse, est mis de côté ou abandonné, et peut être retrouvé et repris
  plus tard. `sf update` apporte les spikes aux projets existants, et un ticket existant peut devenir un spike ([#1528](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1528),
  [#1529](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1529), [#1530](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1530),
  [#1531](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1531), [#1532](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1532),
  [#1533](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1533), [#1588](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1588)).
- **Lignes de branches.** Des lignes de version, de milestone et de flux : des branches qui vivent plus longtemps qu'un ticket. Les tickets partent de leur ligne et y reviennent, `sf workflow line`
  crée les lignes, les met à jour, les déplace et les fait atterrir, et une ligne liée à un milestone n'est ni gelée ni publiée tant que ce milestone a des tickets ouverts
  ([#1431](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1431)).
  - Les réglages des lignes sont dans le manifeste ; les lignes et leur ordre de publication sont lus dans les branches et les milestones
    ([#1432](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1432), [#1433](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1433)).
  - La branche de départ, la cible de la pull request, le suivi de la relecture et le passage en Done suivent la ligne du ticket ([#1434](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1434),
    [#1435](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1435)).
  - Le contrôle du milestone, et les commandes qui créent, synchronisent et font atterrir les lignes, ou déplacent un ticket de l'une à l'autre
    ([#1436](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1436), [#1437](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1437),
    [#1438](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1438), [#1439](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1439),
    [#1440](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1440)).
  - Le travail est reconnu à son contenu : une branche rebasée reste reconnue comme livrée, et `sf status` montre où en est chaque ligne
    ([#1441](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1441), [#1442](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1442)).
- **Emplacement de la CI.** Le projet déclare où tourne sa CI, ses contraintes fermes et les machines qu'on lui prête. Le contrôle avant relecture d'une pull request et les fichiers de CI générés
  suivent cette déclaration, et `sf ci guide` accompagne la mise en place ([#1414](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1414),
  [#1453](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1453)).
  - `sf ci placement` enregistre la politique, tenue par les contraintes fermes, et `ci.overflow` dit où les jobs peuvent aller quand cet ordinateur est chargé
    ([#1415](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1415), [#1416](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1416),
    [#1456](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1456)).
  - Le contrôle avant relecture, les étapes d'AI testing et le workflow GitHub de `sf ci generate` découlent de cet emplacement ([#1417](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1417),
    [#1418](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1418), [#1419](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1419)).
  - `sf ci machine` analyse une machine prêtée avec l'accord de son propriétaire, enregistre ses engagements et la retire. Ses limites sont vérifiées avant les jobs lourds, et `sf ci report` donne les
    heures tournées chaque mois ([#1420](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1420), [#1421](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1421),
    [#1423](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1423), [#1424](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1424)).
  - Le guide mène de l'absence d'emplacement à une CI qui tourne, en conversation avec l'agent ([#1425](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1425)).
- **Blocages partagés.** Quand le scan des dépendances bloque plusieurs pull requests, `sf security ticket` trouve ou crée un seul ticket pour l'alerte, sa correction est déléguée aussitôt, et les
  pull requests bloquées sont réévaluées après le merge ([#1521](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1521)).
  - Un scan en échec est classé comme propre à la pull request, partagé ou mixte, et un blocage partagé reçoit un seul ticket ([#1522](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1522),
    [#1523](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1523)).
  - L'agent dit quelles pull requests la correction débloque, puis le vérifie après le merge ([#1524](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1524),
    [#1525](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1525)).
  - La correction monte d'abord la dépendance ; une étude d'applicabilité est enregistrée quand aucune version corrigée n'existe ([#1526](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1526)).
- Les agents délégués mettent leurs suites complètes de tests en file avec `sf ci queue run` : une seule tourne à la fois, et le hook de garde refuse une suite complète hors de la file
  ([#1330](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1330), [#1471](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1471)).
- Le hook de garde refuse le push forcé d'un agent délégué qui réécrit une ligne ([#1473](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1473)).
- Un banc de mesure pour les contributeurs compare les modèles sur des tickets fixes, à l'appui de la grille de routage ([#934](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/934)).
- `sf srs apply-update` modifie les références UR, DS et TC d'une FR, et `sf srs resync-story` met à jour la Story d'une FR modifiée
  ([#1056](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1056), [#1057](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1057)).
- Les versions candidates sont publiées sur npm sous l'étiquette `next` ([#1401](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1401)).
- `sf agents kimi-pool install` déclare les alias de modèles Kimi Code des agents par niveau ([#1331](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1331)).

### Changements

- **Le routage des modèles suit la dernière version de chaque famille Claude** au lieu d'une version figée. Le registre et ses statistiques retiennent la version qui a tourné, et une version sans prix
  connu reçoit une estimation signalée comme telle ([#1515](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1515), [#1516](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1516),
  [#1517](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1517), [#1518](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1518)).
- **Nouvelle grille de routage pour Claude Code :** Opus planifie, corrige, relit et construit les fonctionnalités et les tests, Sonnet fait les petites modifications, Haiku explore et rédige. La
  table des prix contient Claude Opus 5.6 et Sonnet 5.6 ([#1519](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1519), [#1520](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1520)).
- Un agent délégué arrête ses propres travaux en arrière-plan avant de rendre son verdict ([#1449](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1449)).
- Les adaptateurs de tableau déclarent ce qu'ils savent faire, et aucun garde-fou n'est sauté parce qu'une commande manque à un adaptateur
  ([#1503](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1503), [#1513](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1513),
  [#1543](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1543)).
- Les worktrees des agents clonent les dépendances installées quand le système de fichiers le permet, au lieu d'un `npm ci` complet
  ([#1454](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1454)).

### Corrections

- **Sécurité :** les nouveaux projets et les outils de développement de la CLI utilisent les versions corrigées de `js-yaml`, contre un épuisement de la mémoire (GHSA-2xrw-5p2q-h55j,
  [#1646](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1646)).
- **Sécurité :** les API générées utilisent `mysql2` 3.25.0 sous Prisma, contre une injection SQL (GHSA-f763-mv98-7rv9, [#1491](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1491)).
- Le contrôle de publication refuse quand l'outil de tickets ne peut pas être lu ; il laissait passer ([#1619](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1619)).
- Le contrôle des maquettes refuse le passage en relecture quand les étiquettes du ticket ne peuvent pas être lues ([#1633](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1633)).
- L'association d'un site Jira en français propose « Tâche » pour les tâches, et dit à quoi sert chaque type ([#1632](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1632)).
- Le hook de garde lit les commandes coupées par des guillemets ([#1478](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1478)), et `sf agents refresh` remplace l'ancien hook au lieu d'en
  ajouter un second ([#1486](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1486)).
- `update-status` accepte un ticket qui a plusieurs pull requests ouvertes ([#1403](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1403)).
- Le contrôle `CI / Required gate` réessaie après une erreur passagère de l'API GitHub ([#1404](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1404)).
- Les monorepos générés contiennent un fichier de verrouillage des dépendances ([#1405](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1405)).
- Le workflow « Sync PR review status » démarre de nouveau ([#1409](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1409)).
- Les tickets de rédaction et les tâches internes n'ont plus besoin de `--bypass-srs` ([#1455](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1455)), et un ticket `srs:update` peut modifier
  des pages FR existantes ([#1445](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1445)).
- `sf ci` nomme les clés du manifeste qu'il ne connaît pas ([#1479](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1479)).
- Le skill Atlassian montre un site fictif dans ses exemples d'URL ([#1584](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1584)).

## [1.5.0] - 2026-12-08

Chaque projet reçoit désormais un scan de sécurité des dépendances : il les vérifie contre une politique qui appartient au projet, tourne en CI et écrit un rapport que les outils et les pipelines
savent lire. Un projet qui lance déjà un scanner garde un seul scan, et le développeur choisit lequel.

### Ajouts

- Le harness installe un scan des dépendances, son fichier de politique `security/dependencies.json`, que le projet possède et modifie, et un workflow Dependency security qui le lance en CI. Un
  résultat ne fait échouer le contrôle que si la politique le bloque, et un scan qui ne peut pas conclure le fait échouer aussi ([#1384](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1384)).
- Le scan écrit son rapport dans des fichiers lisibles par une machine, la CI les dépose comme artefact, et le format du rapport et son schéma sont documentés en anglais et en français
  ([#1385](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1385)).
- Le scan est déclaré dans le manifeste (`security.scan`) et dans `.molten/project.json` (`ci.security`), où les autres outils le lisent. `sf security declare` l'enregistre et `sf security status`
  l'affiche ([#1386](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1386)).
- Un seul scan par projet : quand un projet lance déjà un scanner en CI, `sf update` demande une fois s'il faut le garder ou le remplacer par le scan du harness, et enregistre la réponse.
  `sf security scan keep|replace|status|clear` la modifie ensuite, rien n'est installé ni supprimé sans ce choix, et `sf status` l'affiche
  ([#1387](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1387)).

### Corrections

- Les projets générés passent de nouveau leur audit de production, sans l'alerte cross-spawn ([#1377](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1377)).
- Le garde-fou SRS des tickets ne demande une source SRS qu'aux tickets de fonctionnalité : les bugs et les tâches internes n'ont plus besoin de `--bypass-srs`
  ([#1380](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1380)).
- `.claude/settings.json` garde son hook SRS `UserPromptSubmit` pendant une CI locale ([#1382](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1382)).
- `sf status` et `sf workflow show` avertissent quand la CI locale lance un job dont la liste enregistrée du garde-fou omet le statut `local-<job>`
  ([#1388](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1388)).
- `workflow-cli.sh` et `github-projects-cli.sh` n'affichent des couleurs que dans un terminal et respectent `NO_COLOR` ([#1346](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1346)).

## [1.4.0] - 2026-11-30

Les projets générés peuvent terminer l'inscription et les invitations en local : le module email embarque désormais un serveur mail de développement, ces parcours n'ont plus besoin de MailerSend en
ligne. Les skills livrés et les AGENTS.md générés sont nettement plus courts : les agents lisent moins pour le même workflow.

### Ajouts

- Le module email inclut un serveur mail de développement qui reçoit chaque email envoyé par l'application en local, et `sf new` le démarre. Sa mise en place est documentée en anglais et en français
  ([#976](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/976)).
- `sf new --agents` propose l'identifiant d'agent enregistré quand un nom en est proche, comme `kimi-code` ([#1301](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1301)).
- `github-projects-cli.sh` répond à `help`, `--help` et `-h` ([#1316](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1316)).

### Changements

- Les skills workflow, SRS, GitHub Projects, integration-rules et de l'outil SaaSFoundry sont réécrits selon une même norme d'écriture, plus courte
  ([#1097](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1097), [#1098](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1098),
  [#1099](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1099), [#1100](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1100)).
- La région générée d'AGENTS.md et les AGENTS.md de l'api, du web et de la racine du monorepo ne répètent plus les règles que portent les skills. `sf update` retire les sections abandonnées quand il
  migre un CLAUDE.md ([#1101](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1101), [#1342](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1342)).
- Les branches de version candidate et les pull requests de release sont rattachées à leur ticket de release, et le retour de master vers develop saute la synchronisation de revue
  ([#1347](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1347)).
- Un nouveau worktree est installé avant son premier commit : les instructions générées le disent, et les hooks git s'arrêtent avec cette consigne quand les dépendances manquent
  ([#1368](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1368)).
- Aucun agent principal ne change la branche du checkout principal partagé : les agents principaux Kimi Code ouvrent leurs propres worktrees, comme Codex
  ([#1332](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1332)).

### Corrections

#### CLI et workflow

- Un ticket de release atteint Done une fois sa branche RC mergée et supprimée ([#1321](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1321)).
- `ai-status` et la porte de CI locale trouvent une pull request empilée, quelle que soit sa branche cible ([#1280](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1280)).
- Le garde-fou des commits poussés trouve le worktree du ticket quand il est lancé depuis un checkout sur la branche d'un autre ticket
  ([#1345](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1345)).
- `sf update --dry-run` liste tous les fichiers que la mise à jour écrit, y compris AGENTS.md, `.agents/skills`, `.codex/hooks.json` et les agents de palier
  ([#1315](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1315)).
- Un CLI plus ancien ignore les entrées du cache local de routage qu'il ne connaît pas au lieu de rejeter tout le cache ([#1309](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1309)).
- `sf workflow show` n'affiche plus de titre AI Development Rules vide ([#1296](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1296)).
- `sf srs next-ids` lit toutes les pages d'une feature, et `sf srs spawn` associe une Story à son exigence par son titre, et non par les identifiants que cite son corps
  ([#991](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/991), [#1117](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1117)).
- L'exemple de topologie du skill integration-rules montre la ligne de workflow actuelle ([#1297](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1297)).

#### Projets générés

- Les erreurs de validation affichées dans les formulaires suivent la langue courante, et le nom de compte proposé l'utilise aussi ([#983](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/983),
  [#1081](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1081)).
- Les hooks git tournent sous la version de Node que nomme `.nvmrc`, et s'arrêtent avec un message clair quand aucun Node correspondant n'est installé
  ([#1317](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1317)).
- Le build de l'API du monorepo se relance quand la configuration Nest, la configuration Prisma ou le schéma changent ([#1294](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1294)).
- Le halo de la glow card est dimensionné d'après la carte et non plus par un calque de 99999 px, qui faisait monter le moteur de Safari à environ 9 Gio de mémoire
  ([#1367](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1367)).

## [1.3.0] - 2026-11-23

Kimi Code fonctionne désormais comme agent de code aux côtés de Claude Code et de Codex, avec son propre routage et ses agents de palier. Le garde-fou refuse les lignes shell qu'il ne peut pas
vérifier (substitutions, boucles, enchaînements, heredocs d'interpréteur) et indique comment les découper, et un ticket d'interface ne peut pas passer en revue développeur tant que sa maquette n'est
pas validée.

### Ajouts

#### Agents de code

- Chaque profil d'agent de code déclare ses capacités (routage, agents de palier, hooks, worktrees) et la raison de chacune qui lui manque. Les fournisseurs du routage, leurs niveaux d'effort, les
  formats des agents de palier et les libellés de `sf status` en sont déduits ; la sortie de Claude Code et de Codex est inchangée
  ([#1285](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1285)).
- Kimi Code (`kimi`) est routé sur tous les types de tâche, à titre provisoire tant qu'il n'est pas mesuré, et ses délégations sont consignées dans le registre. `sf status` indique lesquelles de ses
  capacités ne sont pas disponibles, et pourquoi ([#1286](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1286)).
- `sf agents refresh` écrit les agents de palier de Kimi Code dans `.kimi-code/agents/`, et chaque route Kimi nomme l'alias de modèle à passer. sf affiche la configuration des alias à coller et
  n'écrit jamais dans `~/.kimi-code` ([#1287](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1287)).

#### Workflow

- Un ticket peut être marqué comme changement d'interface (`--ui`, `set-ui`, `clear-ui`). `record-ui-validation` enregistre la maquette validée, ou le fait que le développeur a fourni les visuels, et
  `update-status` refuse un ticket d'interface qui n'en a pas au moment de passer en revue développeur. `SF_WORKFLOW_BYPASS_UI_MOCKUP_GUARD` est le contournement réservé au développeur
  ([#1305](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1305)).
- Tous les agents de code reçoivent les mêmes consignes pour un ticket d'interface : charger les skills de design de leur hôte, suivre la checklist UI fournie, montrer une maquette HTML autonome avant
  le travail visuel, et mettre en attente la partie visuelle d'un ticket délégué jusqu'au feu vert du développeur ([#1306](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1306)).
- Le garde-fou refuse une ligne shell qui n'est pas une commande simple et indique le découpage à faire. `sf agents shell-guard <refuse|warn|off|status>` enregistre le mode, `sf status` l'affiche et
  `sf update` le signale ([#1251](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1251), [#1253](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1253),
  [#1254](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1254), [#1255](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1255),
  [#1256](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1256)).
- Les hooks git refusent les tickets fictifs (`#TBD`) et les branches sans numéro de ticket : un agent ne peut plus livrer du travail hors du workflow
  ([#1232](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1232)).

### Modifications

- `sf status` nomme le preset de workflow et la CLI qu'atteignent les hooks de garde et de capture, et signale celle qui est trop ancienne pour les exécuter. `sf workflow show` liste les statuts par
  leur nom ([#1228](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1228), [#1249](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1249)).
- `sf new` fait un seul premier commit qui contient le harness et le manifeste ([#969](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/969)).
- Quand `sf update` change la version épinglée de Prisma ou la génération du client API, il régénère les clients commités ; quand il change des versions épinglées sur un lockfile existant, il propose
  de résoudre à nouveau le lockfile ([#1246](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1246), [#1264](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1264),
  [#1229](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1229)).
- `sf workflow use` retire les fichiers et références de workflow du preset précédent et conserve chaque champ de workflow déclaré
  ([#1248](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1248), [#1233](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1233)).
- Dans les applications générées, inviter un utilisateur déjà actif et supprimer un rôle encore attribué sont refusés avec une 409 qui en donne la raison
  ([#988](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/988), [#1221](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1221)).

### Sécurité

- L'API générée impose `effect` 3.22.1 sous `@prisma/config`, ce qui règle l'audit de production (GHSA-7589-6fvf-x4pw) ([#1299](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1299)).

### Corrections

#### CLI et workflow

- `sf update` fonctionne sur un harness dont le `projectName` contient des majuscules ([#966](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/966)).
- `sf feedback bug --auto-repro` joint un extrait du manifeste borné et expurgé, au lieu de dépasser la limite de taille des tickets GitHub sur les projets complets
  ([#972](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/972)).
- Une nouvelle exécution de `sf srs spawn` ne prévoit que les nouvelles Stories, et un Epic existant garde son jalon ([#986](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/986),
  [#1119](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1119)).
- Le skill de commentaires de PR liste les fils de revue avec de vraies commandes `gh`, puis y répond et les résout ([#1005](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1005)).
- Le tableau des options de `sf new` du skill tool-saasfoundry correspond à la vraie commande ([#968](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/968)).
- Un agent délégué qui termine son tour pendant que son propre travail d'arrière-plan tourne est consigné comme intermédiaire, et non comme un échec, et le registre conserve chaque ligne concurrente
  ([#1241](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1241), [#1240](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1240)).

#### Projets générés

- Les hooks git générés fonctionnent sous `sh` (dash) et sur une HEAD détachée ([#1238](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1238),
  [#1227](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1227)).
- La CI générée construit l'application web avant ses tests de bout en bout et passe dès le premier commit ([#979](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/979)).
- Le build web prend en compte chaque fichier qu'il lit, si bien qu'un build en cache n'est jamais périmé ([#1262](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1262)).
- Le serveur de développement web importe les exports nommés de shared-config ([#981](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/981)).
- Les administrateurs de compte peuvent créer des rôles de type d'entité et étendre un rôle attribué jusqu'à ce que son type d'entité autorise ; les invitations en attente comptent parmi les endroits
  où un rôle est utilisé ([#1230](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1230), [#1245](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1245),
  [#1222](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1222)).
- L'utilisateur de test e2e n'accorde plus de permissions aux rôles système partagés ([#987](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/987)).

#### Documentation

- Le bouton du sélecteur d'apparence de la doc est carré comme son rail ([#1226](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1226)).

## [1.2.0] - 2026-11-12

Version de fiabilité et de sécurité. Les applications générées contrôlent l'accès plus strictement : un utilisateur désactivé perd aussitôt l'accès à l'API, et un rôle ne donne de droits que là où il
s'applique. Le workflow impose désormais ce qu'il se contentait de demander : des commits poussés avant AI Testing, une CI locale verte avant Human Testing, et aucun contournement appliqué par un
agent à lui-même.

### Ajouts

#### CLI et workflow

- `sf workflow set-local-ci` enregistre les statuts de CI locale qui doivent être verts sur la tête d'une pull request, et `workflow-cli.sh local-ci-gate` les vérifie. Sans liste enregistrée, la porte
  la déduit de `.molten/project.json` ; une liste vide signifie que le projet n'a pas de CI locale ([#1104](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1104),
  [#1172](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1172), [#1175](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1175)).
- `update-status` refuse AI Testing tant que le travail du ticket n'est pas commité et poussé, et Human Testing tant que les statuts de CI locale requis ne sont pas verts sur la tête de la pull
  request ([#1173](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1173), [#1174](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1174),
  [#1176](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1176)).
- `sf agents guard --host <claude-code|codex>` est un hook qui refuse qu'un agent s'applique lui-même un contournement (`SF_WORKFLOW_BYPASS_*`, `--skip-local-ci`, labels `nature:`) ou lance `ready-pr`
  depuis un worktree délégué. `sf update` l'installe pour Claude Code et Codex ([#1106](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1106),
  [#1212](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1212), [#1213](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1213),
  [#1215](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1215)).
- Une pull request peut résoudre plusieurs tickets : les gardes et `sync-pr-review` traitent chaque ticket qu'elle ferme, et une pull request marquée « Part of #N » reste verte sans déplacer ce ticket
  ([#964](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/964), [#1093](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1093),
  [#1065](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1065)).

#### Statut et mesure des délégations

- `sf status` nomme la CLI qui a produit le rapport et avertit quand elle est plus ancienne que le harness du projet. Le hook de démarrage de session lance la CLI du projet et s'en tient aux faits
  ([#1103](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1103), [#1145](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1145),
  [#1146](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1146), [#1147](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1147),
  [#1148](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1148)).
- `sf status` signale les skills personnels qui masquent un skill du projet, et `sf skill install` installe par défaut dans le projet quand celui-ci est géré
  ([#1107](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1107)).
- Les échecs de capture des délégations vont dans un journal d'erreurs, affiché par `sf status` et `sf agents routing report`. Un agent qui omet sa ligne `SF-DELEGATION` se la voit demander une fois,
  et `sf agents route --record` enregistre la complexité et la nature du ticket ([#1105](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1105),
  [#1159](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1159), [#1160](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1160),
  [#1161](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1161), [#1162](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1162),
  [#1163](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1163)).

#### Harness et instructions des agents

- Les agents délégués ne lancent que les tests concernés pendant le travail, et les suites complètes une seule fois, en AI Testing
  ([#1157](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1157)).

### Modifications

- Les refus des scripts de workflow et de board indiquent que la décision revient au développeur, et le catalogue des contournements précise qui peut appliquer chacun
  ([#1211](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1211), [#1214](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1214)).
- La stack générée est rafraîchie sans changer de version majeure : outillage partagé de lint, de format et de build, runtime et outillage de test de l'API, runtime du web, versions du module storage,
  Radix UI, lucide-react, react-hook-form, React 19.3, orval (client API commité régénéré) et Playwright 1.64 ([#1110](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1110),
  [#1189](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1189) à [#1196](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1196)).

### Sécurité

Changement de comportement pour les projets générés existants : après `sf update`, un accès qui ne fonctionnait qu'à cause de ces défauts est refusé. Vérifiez les attributions de rôles avant la mise à
jour.

- Un rôle attribué sur une entité ne compte plus sur les routes du compte : un admin d'entité ne passe plus les contrôles d'admin du compte. Les routes d'entité et les invitations sont autorisées
  selon leur cible ([#1072](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1072), [#1133](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1133) à
  [#1137](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1137)).
- Seule la plateforme peut modifier un rôle système. Modifier un rôle personnalisé exige le droit de gérer les rôles partout où ce rôle est attribué
  ([#1129](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1129)).
- Les jetons d'accès et de rafraîchissement d'un utilisateur désactivé sont refusés, et la désactivation met fin à ses sessions ([#1140](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1140)).
- Les alertes de dépendances sont corrigées dans la CLI (dont une paire critique sur handlebars ; `simple-git`, inutilisé, est retiré) et dans l'API et le web générés (js-yaml via swagger, fast-uri,
  handlebars, Vite 8.3.5, source-map-js) ([#1108](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1108), [#1109](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1109),
  [#1130](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1130), [#1131](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1131),
  [#1132](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1132), [#1203](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1203)).

### Corrections

#### CLI et workflow

- `update-status` peut faire avancer un Epic parent sur un board sans statut Ready ([#965](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/965)).
- `sf new --profile full` crée les labels du workflow, et le premier `create-ticket --complexity` fonctionne ([#973](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/973)).
- Les Stories créées par spawn reçoivent un statut sur le board ([#1118](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1118)).
- Le message de consentement à la délégation ne propose plus de commit direct sur une branche de travail protégée ([#1124](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1124)).
- `ready-pr` et `draft-pr` fonctionnent depuis le checkout principal ([#1125](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1125)).
- `sf update` conserve l'expéditeur des e-mails du projet dans `deployment-api.yml` ([#1151](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1151)).
- La migration vers `AGENTS.md` réécrit les références aux fichiers `CLAUDE.md` qu'elle supprime, et les monorepos migrés restent sous la limite de 32 Kio de Codex
  ([#1152](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1152), [#1154](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1154)).
- AI Testing ne prend plus un pipeline MoltenTerm sans job pour la CI locale déclarée ([#1155](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1155)).

#### Projets générés

- `npm run services:up` fonctionne sur un projet neuf : le réseau Docker externe est créé ([#978](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/978)).
- La validation d'impact du pre-commit utilise le TypeScript de chaque workspace et n'hérite plus des variables du hook qui cassaient son worktree temporaire
  ([#1027](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1027), [#1153](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1153)).
- Les classes des primitives d'interface sont générées dans les worktrees ([#1048](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1048)).
- Le lint ignore les sorties de test et ne bloque plus après un run E2E ([#1092](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1092)).
- Le dialogue d'invitation d'entité se ferme après l'envoi ([#1200](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1200)).

#### Outillage

- La CI locale est hermétique : les tests ne lisent plus le `sf` global, et le contrôle de format ignore `.tmp/` ([#1128](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1128)).
- Les tests unitaires et d'intégration tiennent sous charge, la lane Docker réessaie après une erreur passagère du registre npm, et le test de cycle de vie depuis la release précédente passe à nouveau
  ([#1171](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1171), [#1205](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1205),
  [#1198](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1198), [#1080](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1080)).

## [1.1.0] - 2026-11-01

Version de fonctionnalités. La délégation des tickets est désormais routée selon le type de tâche, les instructions des agents passent dans `AGENTS.md`, et une exigence fonctionnelle existante peut
être modifiée sur place. Elle corrige aussi les problèmes de `sf srs spawn`, des pull requests et du workflow que les exécutions réelles ont rencontrés.

### Ajouts

#### CLI

- `sf agents route --task <kind>` désigne l'agent de palier pour un type de tâche (exploration, prose, édition ciblée, correction de bug, revue, fonctionnalité multi-fichiers, tests, planification, CI
  terminal). La grille d'allocation est livrée avec ses preuves, et `modules.harness.routing` dans le manifeste peut la surcharger ([#930](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/930),
  [#1006](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1006), [#1007](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1007),
  [#1008](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1008)).
- Chaque agent de code déclaré reçoit un agent de palier par palier de routage (`sf-light`, `sf-edit`, `sf-build`, `sf-fix`, `sf-plan`, `sf-terminal`), avec son propre modèle et son propre effort
  ([#929](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/929), [#1012](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1012),
  [#1013](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1013)). Chaque agent de palier liste aussi les types de tâche qu'il ne sert pas, et une surcharge de routage qui nomme un effort que
  l'hôte ne sait pas exprimer est refusée au lieu de tourner silencieusement avec un autre effort ([#1011](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1011)).
- `sf agents delegation status|allow|decline` enregistre si des agents en arrière-plan peuvent construire des tickets, chacun dans son worktree. Un clone peut surcharger localement la réponse
  partagée, et `sf status` affiche la valeur effective ([#1041](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1041), [#1026](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1026)).
- Les délégations routées sont mesurées. `sf agents outcome record` et `sf agents outcome mark <ticket> rework|human-defect` tiennent un registre du coût et du verdict, et
  `sf agents routing adjust|promote|report|reset` déplace un type de tâche entre paliers dans des bornes déclarées, montre ce qui a changé et l'annule
  ([#1035](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1035), [#1050](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1050),
  [#1051](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1051), [#1052](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1052),
  [#1053](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1053), [#1067](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1067)).
- `sf status` affiche la version de la grille, les surcharges, les agents de palier, le consentement à la délégation et l'état du routage
  ([#933](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/933), [#1053](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1053)).
- `sf srs apply-update` accepte `update-fr`, qui modifie sur place une exigence fonctionnelle existante là où elle est listée. `--dry-run` affiche le plan ancienne valeur vers nouvelle valeur et
  n'écrit rien ([#945](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/945), [#1058](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1058),
  [#1059](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1059)). Quand une conversation révise une exigence existante, les règles d'évaluation du SRS proposent désormais un correctif
  `update-fr` au lieu d'ajouter un nouvel élément de conception ([#1061](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1061)).
- `unlink-subtask` est disponible dans la CLI GitHub Projects et dans la CLI du workflow ([#1039](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1039)).
- Le test IA exécute le pipeline local déclaré par le projet : `molten ci run` lorsque le projet le déclare, la suite npm sinon. `sf status` affiche une ligne `local-ci:`
  ([#943](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/943)).

#### Harness et instructions des agents

- `AGENTS.md` est le fichier d'instructions faisant autorité. Un projet encore piloté par `CLAUDE.md` y est migré, et les diagnostics du harness signalent les instructions masquées, la version de
  Claude Code et la limite de taille des instructions Codex ([#936](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/936), [#937](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/937),
  [#938](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/938), [#939](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/939)).
- Les compétences sont projetées là où chaque hôte les cherche. Le registre enregistre les répertoires de compétences de chaque hôte, les compétences partagées ne sont copiées que pour les hôtes qui
  lisent `.agents/skills`, et les copies conservent le code de la compétence octet pour octet ([#940](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/940),
  [#999](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/999), [#1000](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1000),
  [#1001](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1001)).
- Les instructions générées confient à la session l'orchestration de la délégation. La conversation reste avec le développeur et confie chaque ticket à un agent en arrière-plan, dans son propre
  worktree, au palier que désigne son type de tâche ([#1022](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1022), [#1042](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1042),
  [#1043](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1043)).
- `sf-workflow` nomme les types de tâches et la règle de découpage d'un ticket entre agents ([#1023](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1023)).

#### Workflow

- Le rapport du test IA utilise les titres `## Test plan` et `## Test report` ([#1017](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1017)).
- Les échappatoires du workflow sont recensées dans une seule référence, et le schéma des profils de complexité est documenté ([#261](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/261),
  [#260](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/260)).

### Modifications

- `sf update` apporte à `.claude/settings.json` les hooks de capture de délégation et les permissions, et les maintient à jour à chaque mise à jour. Les ponts d'instructions laissés par les 1.0.0 et
  1.0.1 sont reconnus ([#935](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/935)).
- Le README et la page d'accueil de la documentation décrivent la délégation routée, et une nouvelle page de guide « Délégation routée » (EN et FR) explique la grille, les agents de palier, le
  consentement, la mesure et l'ajustement ([#1086](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1086)).

### Corrections

#### CLI et workflow

- `create-pr` et `ready-pr` acceptent un ticket travaillé depuis une branche de worktree nommée par l'hôte, comme un worktree d'agent Claude Code
  ([#1036](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1036)).
- `pr-review-sync` ne passe plus au rouge pour les branches qui ne nomment aucun ticket, comme les branches de synchronisation de release et les branches `rc-*`
  ([#1016](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1016)). Un clic prématuré sur « Ready for review » est signalé comme une notice, et non comme un contrôle en échec
  ([#1003](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1003)).
- `github-projects-cli.sh list` renvoie tous les éléments d'un board de plus de 200 éléments, et son filtre par statut les voit tous
  ([#1082](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1082)).
- Les scripts du workflow lisent les profils de complexité bloc par bloc et tracent chaque échappatoire utilisée ([#961](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/961)).

#### CLI : `sf srs spawn`

- Le spawn ne recrée plus les Stories déjà créées sous l'Epic, et son `--dry-run` les affiche ([#1037](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1037),
  [#1038](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1038)).
- Les tickets fermés comme non planifiés sont ignorés lorsqu'une exigence fonctionnelle est rapprochée de son ticket ([#1046](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1046)).
- `--version` accepte un identifiant de page Notion écrit sans tirets ([#927](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/927)).
- Les recherches par exigence sont regroupées, et l'exécution attend la fin de la limite de débit de recherche GitHub au lieu d'échouer sur les grandes versions
  ([#952](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/952)).

#### Projets générés

- Les projets générés passent à nouveau l'audit de production : zod 4.6.7 (GHSA-mrhx-c7xc-m3w5) et, dans le lockfile de l'API multirepo, body-parser 2.4.0 (GHSA-27r3-jxmh-p828), et multer 2.5.0
  (GHSA-q7qp-rjg7-q26m) ([#1084](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1084), [#1088](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1088)).

#### Outillage

- La CI locale passe depuis un chemin contenant une espace, garde `dist/` entier pendant un build et maintient la base du cycle de vie en vie pendant ses sondes de démarrage
  ([#1082](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1082)).
- Relancer les jobs de CI en échec conserve l'artefact d'image du cycle de vie, et la spécification de transition de profil dispose d'un délai sur une machine chargée
  ([#891](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/891), [#892](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/892)).

## [1.0.1] - 2026-10-09

Version de maintenance. Elle corrige ce que des projets réels ont rencontré après la 1.0.0 : `sf update` sur des projets personnalisés, l'installation non interactive du harness, l'écriture et le
spawn du SRS, les garde-fous du workflow, ainsi que les fichiers Docker, CI et de déploiement générés.

### Ajouts

#### CLI

- `sf new` et `sf workflow use` acceptent `--project-url <url>` pour rattacher un tableau GitHub Projects existant et `--create-board` pour en créer un sous le propriétaire du remote du dépôt, sans
  question. Un workflow laissé sans tableau est signalé avec la commande exacte pour y remédier ([#821](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/821)).
- `sf new` accepte `--working-branch` et `--pr-target-branch` (`develop` par défaut), `sf workflow` gagne `set-pr-target-branch`, et l'installation indique la branche de travail créée, ou la prochaine
  étape lorsqu'elle n'existe pas encore ([#822](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/822)).
- Le jeton Notion de l'installation non interactive peut venir de la variable d'environnement `NOTION_API_TOKEN` ou d'un compte enregistré avec `sf tools`, si bien que le secret n'a plus à figurer sur
  la ligne de commande ([#823](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/823)).
- `sf --version` et `sf update` signalent que `sf` s'exécute depuis une copie de développement, et `sf update --dry-run --json` expose `cliChannel` : deux machines ne planifient plus des mises à jour
  différentes sans aucun indice ([#859](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/859)).

#### Workflow

- `workflow-cli.sh bootstrap <ticket>` conduit un dépôt vide à travers son premier ticket : il crée le commit racine sur la branche principale, crée la branche de travail, consigne l'exception sur le
  ticket et le passe à Done, sans variable de contournement ([#833](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/833)).
- `github-projects-cli.sh create-ticket <story|task|issue> <title>` crée un ticket de premier niveau dans le tableau, en Backlog, avec son type, sa complexité, sa nature et son jalon
  ([#832](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/832)).
- Contrôle de CI locale : un projet déclare dans `workflow.localCi.requiredStatuses` les statuts de commit que publie sa CI locale. `create-pr` (sans `--draft`) et `ready-pr` refusent un commit de
  tête où l'un d'eux manque ou est rouge, et `--skip-local-ci "<reason>"` est l'échappatoire explicite, consignée ([#918](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/918)).
- `workflow-cli.sh ai-status <ticket> <step> <pending|success|failure> "<description>"` affiche l'avancement de `AI testing` sur la pull request du ticket, sous forme de statut de commit et d'un
  unique commentaire de progression ([#883](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/883)).
- Le moteur de jalons propose une version composée de plusieurs Epics comme un seul candidat `epic-union`, réuni uniquement par des liens que le tableau peut vérifier, avec les preuves conservées par
  Epic ([#561](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/561)).

#### SRS

- `sf srs next-ids --feature <page-url-or-id>` affiche le prochain numéro de version et les identifiants d'exigences libres d'une fonctionnalité
  ([#919](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/919)).
- `sf srs apply-update` prend en charge `add-nfr` ([#917](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/917)).
- `sf srs validate --spec <file>` vérifie une spécification hors ligne, avant l'écriture de toute page ([#877](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/877)).
- Une exigence fonctionnelle peut indiquer sa `complexity`, et `sf srs spawn --complexity <level>` étiquette les Stories dont l'exigence n'en indique aucune
  ([#901](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/901)).

#### Compétences et harness

- `sf new` et `sf update` ajoutent à `.claude/settings.json` une liste `permissions.allow` pour les commandes en lecture seule du harness, afin que les étapes du workflow ne demandent plus
  d'autorisation. Les instructions générées demandent aussi aux agents de modifier les fichiers avec les outils de fichiers natifs plutôt qu'avec des heredocs d'interpréteur
  ([#947](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/947)).

### Corrections

#### CLI : `sf new` et création du tableau

- `sf new --workflow <valeur inconnue>` est refusé avant toute question et liste les presets valides, au lieu d'abandonner la valeur en silence
  ([#895](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/895)).
- `--no-workflow` et `--workflow none` ignorent désormais l'étape workflow d'un `sf new` interactif ([#896](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/896)).
- Un `sf new` interactif prend `--tracker`, `--docs` et `--design` comme réponses, `none` compris, et ne repose plus la question ([#914](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/914)).
- Un nom de projet contenant une apostrophe ou un guillemet ne casse plus la création du projet GitHub ([#897](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/897)).
- Une machine sans `gh` est invitée à l'installer, et non à lancer `gh auth login` ([#898](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/898)).
- Les tableaux créés automatiquement sur un compte personnel reçoivent leur vue Board, au lieu de se terminer par « Could not add the Board view »
  ([#913](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/913)).
- Le récapitulatif de documentation de `sf new` n'affiche plus de puce au libellé vide ([#890](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/890)).
- `sf srs spawn --version` est transmis au spawner ; auparavant, l'option globale `--version` l'absorbait, affichait la version de la CLI et sortait avec le code 0 sans rien créer
  ([#834](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/834)).
- `sf status` nomme la branche d'un dépôt sans commit (`main (no commits yet)`) au lieu d'afficher « detached » ou « Branch unknown »
  ([#825](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/825)).
- `sf workflow validate` exécute directement la vérification du manifeste et indique un remède pour chaque problème, au lieu de signaler une compétence de validation qu'aucune version ne fournit
  ([#824](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/824)).
- Les guides du harness indiquent les vrais prérequis : Node 22 et npm 10 pour la CLI, Node 24 et npm 11 pour la pile générée ([#826](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/826)).

#### CLI : `sf update`

- Une mise à jour qui se termine avec des conflits atteint désormais la nouvelle version : fusionner ou écarter les fichiers `.saasfoundry.new` suffit à tout résoudre et l'exécution suivante ne
  signale rien, au lieu d'entrer de nouveau en conflit sur chaque modification locale conservée ([#856](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/856)).
- Les personnalisations ne sont plus écrasées par la mise à jour suivante : les références sont enregistrées à partir de ce que la CLI a généré, et non d'un balayage des fichiers du projet, si bien
  que les sources du projet ne deviennent plus des templates suivis ([#879](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/879)).
- Le code généré (clients orval, `openapi.json`, modèles Prisma générés) n'est plus suivi comme un template : il cesse d'entrer en conflit à chaque mise à jour et n'est plus supprimé
  ([#874](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/874)).
- `sf update` ne supprime plus les scripts de la compétence `sf-srs` d'un projet full-stack avec SRS ([#857](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/857)).
- Les fichiers de template que la nouvelle CLI ne génère plus sont de nouveau supprimés lorsqu'ils sont intacts, et figurent dans le plan, le rapport de dry-run et le récapitulatif ; un fichier
  modifié n'est jamais supprimé ([#865](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/865)). Un fichier obsolète conservé reste suivi : activer plus tard le module qui le génère à nouveau ne
  s'arrête plus dessus ([#882](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/882)).
- La migration du manifeste réécrit les motifs de branche `feature/{name}` et `fix/{name}` pour qu'ils nomment le ticket, ce qui corrige le refus de `In review` et `Done` sur les projets migrés ; les
  garde-fous indiquent désormais lorsqu'aucun motif configuré ne peut identifier un ticket ([#864](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/864)).
- Le package npm publié embarque désormais les trois templates `.gitignore` : `sf new` ne génère plus de projet sans `.gitignore` et `sf update` n'en supprime plus
  ([#875](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/875)).
- Les `package.json` régénérés conservent leur description et ne pointent plus vers le dépôt de la CLI ([#858](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/858)).
- Un monorepo ne conserve plus un second `.claude/` dans chaque application avec un hook `SessionStart` en double ; la migration du harness supprime la copie lorsqu'elle est intacte et signale tout
  fichier que vous avez modifié ([#425](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/425)).

#### Workflow : garde-fous, pull requests, jalons

- Le garde-fou de complexité accepte une étiquette `srs:drafting`, `srs:update` ou `srs:new` : les tickets de rédaction SRS peuvent passer en `In progress` sans étiquette de complexité arbitraire
  ([#851](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/851)), et il ne bloque plus les changements de statut des Epics ([#839](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/839)).
- La remontée de statut des Epics suit les statuts du workflow du projet : un Epic Solo passe directement à `In progress` au lieu d'échouer sur un statut `Ready` qu'il n'a pas
  ([#838](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/838)).
- Passer un ticket à `Done` ferme son issue GitHub lorsque l'automatisation du tableau ne l'a pas fait, et échoue en nommant l'issue si elle reste ouverte ; cela couvre les tickets de rédaction fermés
  par `transition-drafting done` ([#920](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/920)).
- Les scripts du workflow épinglent `gh` sur le dépôt `origin` : un remote `upstream` dans un fork ne redirige plus les commandes de ticket et de pull request vers le projet d'origine ; `sf status`
  signale lorsqu'un appel `gh` nu viserait un autre dépôt que `origin` ([#840](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/840)).
- Dans le workflow Solo, la fusion d'une pull request dans la branche de travail passe désormais son ticket à `Done` et ferme l'issue, comme l'annonce la bannière de `In review`
  ([#845](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/845)).
- `pr-review-sync` réagit aussi aux pull requests ouvertes directement prêtes pour la revue : `create-pr` sans `--draft` ne laisse plus le ticket en `AI testing`
  ([#876](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/876)), et un événement refusé nomme désormais la première condition non satisfaite, comme une ligne `Resolves #N` absente
  ([#846](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/846)).
- `milestone assign` accepte un seul numéro d'issue et n'affiche un succès que pour ce que GitHub confirme, au lieu de traiter le premier numéro d'une liste et de les déclarer tous
  ([#562](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/562)).
- `create-subtask` place l'enfant sur le jalon de son parent, ou sur celui que nomme `--milestone`, et l'indique ([#617](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/617)).
- Le moteur de jalons voit un Epic terminé et nomme chaque Epic qu'il écarte : une version ne disparaît plus au moment où elle est prête à être livrée
  ([#560](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/560)).

#### SRS : `sf srs write`, `spawn`, `apply-update`

- `sf srs write` et les autres actions SRS refusent une option inconnue avec le code de sortie 2 avant toute écriture ; `--dry-run`, qui n'existe pas, était ignoré et créait un arbre complet en double
  ([#877](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/877)).
- Les champs `businessValue` et `scope` d'une fonctionnalité sont affichés sur sa page ([#843](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/843)).
- La page de fonctionnalité montre les descriptions des DS et liste les FR liées à chaque UR ([#850](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/850)).
- Une nouvelle version peut être écrite sous une fonctionnalité créée dans un lot précédent, en nommant la page de la fonctionnalité dans `epic.parentId`
  ([#899](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/899)).
- Les éléments UR, DS, TC et NFR portés par les candidats FR et les versions sont listés dans les tableaux de la fonctionnalité, au lieu d'être abandonnés en silence
  ([#900](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/900)).
- Une FR ajoutée à une version existante apparaît dans le tableau des FR et la liste des changements de la version, ainsi que dans les tableaux de la fonctionnalité ; `apply-update` place ses ajouts
  dans ces tableaux plutôt que sous des titres « Added … » ([#917](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/917)).
- Un titre de version ou un identifiant d'exigence qui existe déjà sous la fonctionnalité est refusé avant toute écriture : deux sessions ne produisent plus de versions ni d'identifiants en double
  ([#919](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/919)).
- Une FR dont les critères d'acceptation dépassent la limite de 2000 caractères de Notion dans une cellule de tableau est écrite, répartie sur plusieurs objets texte
  ([#916](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/916)).
- `sf srs spawn` ajoute l'Epic et les Stories au tableau du projet en Backlog ([#836](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/836)), remplit leur corps à partir des pages FR et version
  : exigences utilisateur, critères d'acceptation, valeur métier, périmètre ([#837](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/837)), et étiquette les Stories avec la complexité indiquée
  par leur FR ([#901](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/901)).
- `spawn --reconciliation-plan` fonctionne lorsque spawn crée lui-même l'Epic de version, et l'Epic possède les Stories à la place du ticket de rédaction
  ([#855](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/855)).
- `transition-drafting <N> ai-draft` n'échoue plus dans tous les projets : il affiche la procédure de rédaction, ou écrit une spécification rédigée avec `--spec <file>`
  ([#849](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/849)).
- `srs-cli.sh` trouve une CLI installée globalement (`npm i -g saasfoundryai-cli`) ([#835](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/835)).

#### Compétences et harness

- La projection `.agents` des compétences ne corrompt plus le code en ligne qui se termine par `!` ([#903](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/903)).
- Codex reçoit les compétences partagées complètes, y compris `sf-srs` et les documents de statuts du workflow ([#828](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/828)).
- `sf-srs`, `sf-workflow`, `sf-tool-github-projects` et les compétences d'outils Jira, Linear et Notion déclarent une description dans leur frontmatter : les agents les découvrent par leurs mots-clés
  de déclenchement ([#829](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/829)).
- Un harness sans SRS n'enregistre plus le hook `UserPromptSubmit` qui pointe vers un script absent ([#827](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/827)), et n'installe plus
  `sf-integration-rules`, qui vise la pile NestJS/React générée ([#831](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/831)).
- `sf-git-commit` et `sf-git-fix-pr-comments` commitent dans le format que déclare le manifeste (`workflow.commitFormat`) ([#830](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/830)) ;
  `sf-git-create-pr` cible `workflow.prTargetBranch`, `sf-utils-fix-errors` ne parle plus de pnpm, et `sf-git-merge` se limite au rebase de la branche du ticket
  ([#430](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/430)).
- Les templates `.claude/README.md` et `CLAUDE.md` ne listent que des compétences qui existent ([#425](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/425)).
- `sf-integration-rules` documente les portées RBAC v2, les routes d'administration et le tableau « appel direct ou enveloppe » des hooks
  ([#432](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/432)).
- La compétence d'outil Figma ne livre plus d'identifiants privés d'équipe et de projet, et l'installateur de `sf-srs` avertit lorsqu'un script ne peut pas être rendu exécutable
  ([#433](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/433)).
- `read-project.sh` de la compétence `sf-tool-saasfoundry` fonctionne de nouveau avec le catalogue renvoyé par `sf modules list --json`
  ([#866](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/866)).

#### Application générée : Docker, CI, déploiement, marque

- Les Dockerfiles de production et le déploiement générés fonctionnent : génération Prisma avec le schéma multi-fichiers, packages du workspace copiés, bon chemin de démarrage, health checks
  opérationnels, répertoire de logs accessible en écriture, nginx qui suit les redéploiements de l'API, et workflows de déploiement qui ne ciblent plus un NAS Synology
  ([#861](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/861)).
- Les Dockerfiles se construisent avec la version de Node que déclare `.nvmrc` : `npm ci` n'échoue plus sur l'exigence npm 11 pendant `docker build`
  ([#860](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/860)).
- Les workflows de déploiement attendent les tests du commit poussé et ne déploient que s'ils réussissent ([#889](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/889)).
- Un déploiement monorepo reçoit désormais la configuration MailerSend dans le `.env` du serveur ([#888](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/888)).
- Les applications générées nomment le projet, et non SaaSFoundryAI, dans leurs e-mails, l'onglet du navigateur, l'en-tête et le logo provisoire, via `APP_NAME` et `VITE_APP_NAME`
  ([#886](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/886)), ainsi que dans le titre, la description et le contact OpenAPI, qui ne portent plus l'adresse de l'auteur de la CLI
  ([#884](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/884)).
- `@prisma/adapter-pg` est aligné sur `prisma` et `@prisma/client` ([#862](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/862)).
- Avec le module de stockage, le fichier généré `organization.service.spec.ts` passe le lint du projet ([#863](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/863)).
- Le contrôle de CI obligatoire généré est exposé dès le début d'une exécution : le succès d'une exécution en brouillon ne satisfait plus un ruleset pendant que l'exécution « prête » est encore en
  validation ([#847](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/847)).
- Les workflows générés utilisent des versions d'actions sur Node.js 24, épinglées par commit, ce qui met fin aux avertissements de dépréciation
  ([#848](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/848)).
- La validation d'impact générée passe son propre contrôle de format et n'exécute plus la suite de bout en bout à presque chaque commit
  ([#867](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/867)).

#### Outillage

- La validation des commits du dépôt de la CLI ne vérifie que ce que le commit touche et garde Docker hors du hook pré-commit ([#852](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/852),
  [#878](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/878)).
- La voie de tests de cycle de vie relance `npm ci` après une coupure réseau du registre, au lieu d'échouer ([#908](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/908)).

## [1.0.0] - 2026-09-27

### Ajouts

#### Commandes CLI

- **`sf modules`** ([#60](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/60)) — `list`, `info` et `match` interrogent le catalogue et classent les intentions par score pondéré.
- **`sf skill`** ([#61](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/61)) — installation, mise à jour et désinstallation des compétences ; `sf uninstall --all` effectue le nettoyage complet.
- **`sf feedback`** ([#62](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/62)) — demande de module, signalement de défaut, liste des propositions et vote communautaire.
- **`sf tools`** — gestion des identifiants multi-comptes pour les services externes.
- **`sf docs`** — serveur local pour la documentation incluse dans le package, utilisable hors ligne.
- **`sf status`** — état du manifeste, des modules et des préconditions sans réinterroger les choix déjà enregistrés.

#### Mode non interactif

- `sf new --non-interactive` expose les options nécessaires au scaffolding scripté ([#58](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/58)).
- `sf update` fournit le dry-run, les stratégies de conflit et l'acceptation explicite des mises à jour de templates ([#59](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/59)).

#### Système de workflow

- Deux presets natifs :
  - **SaaSFoundry**, 7 statuts : `Backlog → Ready → In progress → AI testing → Human testing → In review → Done` ;
  - **SaaSFoundry Solo**, 5 statuts : `Backlog → In progress → AI testing → In review → Done`.
- Création, sauvegarde et réutilisation de workflows personnalisés.
- Quatre niveaux de complexité, avec analyse, approbation, tests et revue contradictoire adaptés au risque.
- Adaptateur GitHub Projects complet, incluant les sous-issues natives et les protections de transition.
- Jira et Linear disponibles à titre expérimental ; Notion fournit le backend SRS v1 complet mais pas un tracker de workflow complet.
- Fermeture progressive des sous-tickets et blocage de la fin du parent tant qu'un enfant reste incomplet ([#79](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/79)).

#### Écosystème de compétences

- **`sf-workflow`** — skill d'orchestration unique, pilotée par le manifeste, compatible Team, Solo et Custom, avec une rigueur adaptée à la complexité.
- **`sf-tool-saasfoundry`** ([#18](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/18)) — prévention de la réinvention, orchestration du feedback et aide aux commandes `sf new` / `sf update`.
- Règles d'intégration partagées pour les modules backend, les pages frontend, les permissions RBAC et les raccordements transverses.
- Schéma de catalogue enrichi ([#60](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/60)).
- Détection du projet et scoring anti-réinvention ([#106](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/106), [#123](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/123)).

#### Infrastructure

- Validation locale et GitHub adaptée à l'impact pour SaaSFoundryAI et les projets monorepo/multirepo générés, avec fallback complet conservateur et contrôle obligatoire stable
  ([#797](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/797)).
- Contrôles pré-commit rapides et validation Docker explicite pendant `AI testing` ([#33](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/33)).
- Couverture Codecov et badge associé.
- Cache local du schéma avec commande de purge ([#137](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/137)).
- Synchronisation de l'adaptateur GitHub Projects et protection contre la dérive ([#138](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/138)).
- Parcours de cycle de vie réels, du navigateur à l'API et PostgreSQL, pour génération et mise à jour.

### Modifications

- La configuration du workflow est centralisée dans `.saasfoundry.json` ; l'ancien `.saasfoundry-workflow.json` est obsolète.
- `getAvailableModules` utilise désormais le catalogue enrichi ([#60](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/60)).
- Le harness peut être utilisé avec plusieurs agents déclarés et conserve la même source de vérité partagée.

### Corrections

- Message d'erreur généralisé lorsque le mode non interactif manque de valeurs ([#59](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/59)).
- `_cache_fresh` tient compte de `OSTYPE` afin d'utiliser le bon champ de `stat` sous GNU ([#135](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/135)).

## [1.0.0-beta]

Première version bêta du générateur :

- **Backend** : NestJS 11, Prisma 7 avec driver adapters, PostgreSQL 16, JWT, Passport et Zod 4.
- **Frontend** : React 19, React Router v7, Vite 7, Tailwind CSS 4, Radix UI, ShadCN UI, React Query, React Hook Form, Zod 4 et i18next.
- **Infrastructure** : builds Docker multi-étapes, Nginx et réseau `saasfoundry-network`.
- **Topologies** : monorepo et multirepo.
- **Modules optionnels** : email MailerSend, stockage S3, analytics Umami, PWA et SRS/harness selon la configuration.
