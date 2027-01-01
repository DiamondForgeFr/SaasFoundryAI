# sf srs

Pilotez l'espace SRS : l'arborescence de spécification à partir de laquelle l'agent rédige et génère des tickets.

Il s'agit du **chemin sans IA** : chaque opération ci-dessous peut aussi être demandée à l'agent dans la conversation. Celui-ci appelle alors les mêmes commandes par l'intermédiaire de la skill
`sf-srs`. Les commandes rendent ces opérations scriptables, testables et inspectables sans faire intervenir de modèle.

## Utilisation

```bash
sf srs <action> [args...]
```

Le [module SRS](/fr/modules/srs) doit être installé et un backend doit être configuré dans `.saasfoundry.json`, sous `tools.srs`.

## Actions

| Action         | Fonction                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------- |
| `help`         | Afficher l'aide                                                                             |
| `validate`     | Tester le backend configuré, ou vérifier une spécification hors ligne avec `--spec`         |
| `browse`       | Lister en JSON les enfants directs d'une page parente                                       |
| `draft`        | Produire un brouillon depuis des pages du backend ou une analyse du code                    |
| `write`        | Appliquer un fichier de spécification `DraftCandidate[]` via l'adaptateur                   |
| `versions`     | Lister les versions déclarées dans le SRS, source des propositions de périmètre de release  |
| `next-ids`     | Prochain numéro de version et prochains identifiants libres d’une fonctionnalité            |
| `spawn`        | Transformer une page Epic en tickets                                                        |
| `normalize`    | Énumérer les pages FR d'un Epic et créer les sous-tickets Story                             |
| `apply-update` | Ajouter une exigence, ou modifier une FR, une fonctionnalité ou une version sur place       |
| `resync-story` | Remettre en phase la Story générée depuis une FR avec la page de cette FR, une fois amendée |
| `eval`         | Mesurer l'actualité du SRS par rapport au code                                              |
| `ticket-gate`  | Lire ou enregistrer les tickets que le CLI du board crée sans page SRS                      |

### Détails

```bash
sf srs validate [manifest]
sf srs validate --spec <path>
sf srs browse --parent <id> [--manifest <path>]

sf srs draft --from notion-pages --ids <id1,id2,...> [--manifest <path>]
sf srs draft --from codebase [--path <dir>] [--manifest <path>]

sf srs write --spec <path> [--manifest <path>] [--no-clear-pending]
sf srs versions [--root-page <id>] [--manifest <path>]
sf srs next-ids --feature <page-url-or-id> [--json] [--manifest <path>]

sf srs spawn --epic <page-url-or-id> [--ticket <n>] [--version <title-url-or-id>]
             [--milestone <name>] [--complexity <level>] [--dry-run] [--manifest <path>] [--bypass-reason <text>]
sf srs spawn --epic <page-url-or-id> --amendment --drafting-ticket <n> [--fr <FR-A,FR-B>] [--version <title-url-or-id>]
             [--milestone <name>] [--complexity <level>] [--ticket <open epic>] [--dry-run] [--manifest <path>]

sf srs normalize [--feature <url-or-id>] [--version-name <name>] [--apply]
                 [--manifest <path>] [--root-page <id>]

sf srs apply-update [--patch <path>] [--dry-run] [--manifest <path>]
sf srs resync-story --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest <path>]
sf srs eval [--path <dir>] [--root-page <id>] [--threshold <pct>] [--json] [--manifest <path>]

sf srs ticket-gate [status] [--json]
sf srs ticket-gate exempt <bug|internal-task|task...|none> [--json]
```

`ticket-gate` lit ou enregistre les types de ticket que `create-ticket`, `create-subtask` et `create-epic` créent sans page SRS (règle 8), dans `tools.srs.ticketGate.exempt`. Absent, il exempte un
`bug` (type `issue`, ou `--complexity bug`) et une `internal-task` (`task --internal`, ou le `--nature internal` du développeur) ; `task` exempte toute tâche, `none` n'exempte rien, et une story ou un
epic n'est jamais exempté. Le choix des types revient au développeur. Un ticket qui rédige le SRS (`task --drafting <new|update>`) n’est d’aucun de ces types : il passe quelle que soit la liste, et
son label `srs:*` le place sous les garde-fous de rédaction. La commande sort en code 3 sur un projet sans backend SRS.

`write` relit la fonctionnalité à laquelle il ajoute une version, juste avant la première page, et refuse le lot (code 2, rien n’est écrit) si cette fonctionnalité porte déjà le titre ou le numéro de
version, ou l’un des identifiants UR/FR/DS/TC/NFR que le lot déclare : deux sessions qui étendaient la même fonctionnalité écrivaient le même `v3` et les mêmes identifiants. `next-ids` donne les
numéros à utiliser, lus dans le SRS lui-même plutôt que dans une lecture antérieure.

Les deux lisent toutes les pages de la fonctionnalité : sa page, ses pages de version, les pages FR et les pages en dessous, avec le contenu des blocs repliables, encadrés, colonnes et sous-listes. Un
identifiant compte partout où il est écrit : une cellule de tableau (cellules Related UR/DS/TC comprises), un titre, un paragraphe, un élément de liste ou un titre de page. Un identifiant
sous-numéroté comme `TC-LOAN-001-1` réserve aussi `TC-LOAN-001`. `next-ids` ne propose de numéros que dans les domaines où la fonctionnalité numérote ses propres exigences : un identifiant cité depuis
une autre fonctionnalité n’y donne pas de suite.

`write` refuse aussi un identifiant que la fonctionnalité ne fait que mentionner, sans ligne de tableau ni page à lui, et nomme la page où il l’a trouvé : sa ligne manque peut-être dans les tableaux,
ou il appartient à une autre fonctionnalité. Une FR peut citer un tel identifiant, pas le déclarer. S’il est destiné au contenu que vous écrivez, retirez-le du lot et ajoutez-le avec `apply-update`.
Seule exception : une FR que sa version liste sans qu’aucune page ne la porte, comme en laisse un lot arrêté en chemin, est écrite si elle est rattachée à cette version.

Trois endroits ne sont pas lus : les lignes d’une base de données Notion, les commentaires de page, et les identifiants qu’un intervalle sous-entend (`TC-LOAN-001…025` ne compte que pour
`TC-LOAN-001`). La lecture fait une requête par page, une par tableau et une par bloc qui en contient d’autres, trois pages à la fois : elle peut prendre une minute sur une fonctionnalité de plusieurs
dizaines de pages FR. Une page illisible arrête la commande.

`apply-update` ajoute une UR, une FR, un DS, un TC ou une NFR (`add-ur`, `add-fr`, `add-ds`, `add-tc`, `add-nfr`) là où `write` l’aurait mis : dans son tableau sur la page de la fonctionnalité, avec
la version de la page visée, et pour une FR aussi dans le tableau des FR et la liste des changements de sa version. Il n’ajoute sous un titre « Added … » que si la page n’appartient pas au SRS ou si
le tableau manque, et le signale.

### Modifier une FR existante

`apply-update` modifie aussi, sur place, une FR qui existe déjà, avec un correctif `update-fr`. Le correctif désigne la FR par son identifiant et les champs qui changent :

```json
{
  "kind": "update-fr",
  "frId": "FR-AEX-014",
  "changes": {
    "description": "Routes by the cost of delivering a ticket, duration included.",
    "acceptanceCriteria": { "add": ["Durations break ties between tiers"], "remove": ["Exact text of a criterion to drop"] }
  },
  "change": "Amends FR-AEX-014 — cost per delivered ticket"
}
```

`changes` peut contenir `title`, `description`, `priority` (`P1`, `P2` ou `P3`), `complexity`, `endpoint`, `requestBody`, `securityRationale`, `acceptanceCriteria`, `validationRules` et les références
`urRefs`, `dsRefs` et `tcRefs`. Une liste prend le tableau entier, qui la remplace en gardant son ordre, ou `{ "add": […], "remove": […] }`, qui la modifie : `remove` désigne le texte exact d’une
entrée, une entrée déjà présente n’est pas ajoutée une seconde fois, et une entrée absente de la liste produit seulement un avertissement.

Un critère s’adresse aussi par son identifiant, `AC-<n>` : l’étiquette qui l’ouvre, sinon sa position dans la liste. `{ "replace": [{ "id": "AC-2", "text": "…" }] }` le reformule là où il se trouve,
il garde donc sa place, `{ "remove": [{ "id": "AC-3" }] }` retire un critère étiqueté, et `add` ajoute à la fin. Un identifiant que la liste ne contient pas est refusé.

Les références portent les identifiants des exigences utilisateur (`UR-…`), des spécifications de conception (`DS-…`) et des cas de test (`TC-…`) de la FR. Elles prennent les deux mêmes formes : le
tableau entier, qui fixe la liste (`[]` la vide), ou `{ "add": […], "remove": […] }`. Les identifiants sont nettoyés et mis en majuscules, un identifiant d’une autre catégorie (un `DS-…` dans
`urRefs`) est refusé, et il n’y a pas de `replace` : un identifiant ne se reformule pas.

```json
{ "kind": "update-fr", "frId": "FR-AEX-014", "changes": { "urRefs": { "add": ["UR-AEX-3"], "remove": ["UR-AEX-2"] } } }
```

La FR change là où elle est listée, et rien n’est ajouté comme élément séparé :

- la page de la FR : son tableau Summary et son tableau Field/Value, et pour un nouveau titre son titre de section et le titre de la page ;
- le tableau des FR de la version qui contient la FR, et celui de sa fonctionnalité (ils affichent le titre et la priorité ; celui de la fonctionnalité affiche aussi les cellules Related UR et Related
  DS, mais n’a pas de colonne Related TC) ;
- pour les références, la cellule Related FR des lignes UR, DS et TC de la page de la fonctionnalité, qui nomment les FR qui pointent vers elles : la FR rejoint les lignes qu’un `add` nomme ou que
  contient un tableau entier, et quitte celles qu’un `remove` nomme. Un tableau entier retire aussi la FR de toutes les autres lignes de ce tableau, quel que soit l’auteur du lien, pour que ses liens
  se lisent pareil des deux côtés ; `add` et `remove` ne touchent aucune autre ligne. Une cellule Related FR est réécrite en texte brut : une mention ou un lien qu’on y a mis à la main est perdu, ce
  que `--dry-run` montre ;
- une ligne dans la liste « What changed in this version » de la version qui contient la FR : le `change` du correctif, ou `Amends <id> — <titre> (<champs>)`. `versionPageId` l’inscrit à la place sur
  une autre version de la même fonctionnalité, pour une FR d’une version antérieure modifiée pendant des travaux ultérieurs.

Pour un ticket `srs:update`, ajoutez `"ticket": "<n>"`. La page de la FR reçoit alors `Changed for #<n> — <changement> [acceptance criteria: AC-2 replaced, AC-5 added]` dans sa section Changes (créée
à la fin de la page si elle manque), et la ligne de la version se termine par `(#<n>)`. `changes` peut valoir `{}` avec un `change`, pour consigner un amendement déjà appliqué. `spawn --amendment` lit
ces lignes. Un projet dont les tickets ont des [clés](/fr/cli/sf-workflow#cles-de-ticket) reçoit la clé partout où cette page écrit `#<n>` : `Changed for PROJ-12 — …`, `(PROJ-12)`.

`--dry-run` affiche l’ancienne et la nouvelle valeur de chaque cellule, la ligne de changement et les avertissements, et n’écrit rien. Appliquer le correctif pour de bon affiche le même document avec
`"dryRun": false` :

```json
{
  "kind": "update-fr",
  "frId": "FR-AEX-014",
  "dryRun": true,
  "changes": [{ "page": "fr", "where": "FR page › Description", "before": "…", "after": "Routes by the cost of delivering a ticket, duration included." }],
  "changeLine": { "status": "would-add", "text": "Amends FR-AEX-014 — cost per delivered ticket", "versionTitle": "v1 — Routing" },
  "before": { "description": "…" },
  "followUps": [
    "Story #1017 (open) was spawned from FR-AEX-014 and keeps the old text: run `sf srs resync-story --fr FR-AEX-014 --dry-run` to see what it would change, then without --dry-run to bring it back in line."
  ]
}
```

Ce qu’il refuse, avec le code `2` et sans rien écrire : un identifiant de FR qu’aucune page ne porte ou que plusieurs pages portent (`pageId` désigne celle à modifier), un `pageId` ou un
`versionPageId` qui ne convient pas, une page de FR qui ne peut pas recevoir le changement (page écrite avant l’existence de la ligne Complexity, ou modifiée à la main), un correctif vide, un champ
inconnu, une valeur hors de `P1`–`P3` ou des niveaux de complexité, `id` et `group`, ainsi qu’une référence vers un identifiant qu’aucune ligne du tableau UR, DS ou TC de la fonctionnalité ne liste
(un identifiant d’une autre fonctionnalité est refusé aussi, puisque seule la page de la fonctionnalité de la FR est lue). Un identifiant que la page de la FR liste déjà mais qu’aucune ligne ne liste
(écrit avant, ou à la main) est conservé à la place, et le `notPlaced` du résultat dit que sa cellule Related FR n’est pas mise à jour ; un identifiant retiré n’a pas besoin d’être une ligne. Un
backend dont l’adaptateur ne sait pas modifier une page existante sort avec le code `5` et n’écrit rien ; Notion le sait. `--dry-run` appartient à `update-fr` et `update-epic` : un correctif `add-*`
avec `--dry-run` sort avec le code `2` au lieu d’écrire.

On peut le rejouer sans risque. Une cellule déjà à sa valeur est laissée telle quelle et la ligne de changement n’est pas écrite deux fois : appliquer deux fois le même correctif n’écrit rien la
seconde fois. La page de la FR est écrite en premier, puis le tableau de la version, celui de la fonctionnalité, les lignes UR, DS et TC et la ligne de changement, de sorte que l’historique ne déclare
jamais un changement que les tableaux n’ont pas. Une écriture qui s’arrête en cours de route sort avec le code `6` et affiche `applied`, `pending` et `before` ; appliquer de nouveau le même correctif
la termine, et un correctif dont les `changes` sont ce `before` revient en arrière (les références reviennent en tableaux entiers). Les cellules Related FR sont posées d’après le correctif, jamais
comparées à la page de la FR : une écriture qui s’est arrêtée après celle de la page de la FR laisse donc bien des lignes à terminer.

La Story déjà générée depuis la FR garde le texte qu’avait la FR tant qu’elle n’est pas remise en phase : `apply-update` n’écrit jamais dans un ticket, puisque le développeur a pu y écrire. Le
`followUps` du résultat nomme la Story et la commande qui la remet en phase, [`resync-story`](#remettre-en-phase-une-story-apres-l-amendement-de-sa-fr) ; pour un ticket `srs:update`,
`spawn --amendment` crée la Story qui dit ce qui a changé. Un changement de `tcRefs` seul n’a pas de `followUps` : la Story montre les exigences utilisateur et les références de conception, pas les
cas de test.

### Modifier une fonctionnalité ou une version

Le Scope et la Business Value d’une fonctionnalité ou d’une version se reformulent avec un correctif `update-epic` :

```json
{
  "kind": "update-epic",
  "pageId": "<feature or version page id>",
  "changes": { "scope": "…", "businessValue": "…" },
  "change": "Scope now covers duration-based routing",
  "ticket": "<n>"
}
```

Le texte change là où il se trouve, et une ligne le consigne : dans « What changed in this version » de la version, ou dans la section Changes de la fonctionnalité. `ticket` est facultatif et fait ce
qu’il fait pour une FR. `--dry-run` affiche l’ancien et le nouveau texte et n’écrit rien. Le correctif est refusé, avec le code `2` et sans rien écrire, pour une page FR, une page extérieure au SRS et
une page sans cette section.

### Remettre en phase une Story après l’amendement de sa FR

```bash
sf srs resync-story --fr <FR-ID> [--page <fr-page-id>] [--ticket <n>] [--dry-run] [--manifest <path>]
```

Une Story garde le texte qu’avait sa FR quand `spawn` l’a créée. `resync-story` lit la page de la FR telle qu’elle est maintenant (avec les narrations des exigences utilisateur et les titres de
conception de la page de sa fonctionnalité) et la Story telle qu’elle est, puis remet la Story en phase sans prendre au développeur ce qu’il y a écrit. Elle sert aussi bien une page amendée avec
`apply-update` qu’une page modifiée à la main. `--dry-run` lit tout et n’écrit rien ; appliquez quand le plan est bon. `--page` désigne la page de la FR quand plusieurs portent son identifiant.

**Ce qu’elle change.** Le titre et les sections qui découlent de la FR : Objective, Context (User Requirements), Scope (Functional Requirements), Acceptance Criteria, Specifications, Constraints et
Design References. Dependencies, le texte avant le premier titre et toute section que le modèle n’écrit pas ne sont jamais touchés, et une section absente de la Story n’est pas ajoutée. La priorité ne
figure sur aucune Story : un changement de priorité ne change donc rien.

**Ce qui distingue le texte du SRS de celui du développeur.** `spawn` termine chaque corps de Story par un marqueur, `<!-- sf-srs-story: FR-AEX-014 … -->`, qui porte l’empreinte de ce que le SRS a
proposé pour chacune de ces parties. Une partie qui a toujours cette empreinte est réécrite. Une partie qui ne l’a plus a été écrite par quelqu’un : elle est **retenue**, laissée telle quelle, et le
commentaire la cite à côté de ce que dit la page de la FR, pour que vous les fusionniez à la main. Une partie retenue le reste, sans rien redire, jusqu’à ce que le développeur l’aligne. Une Story
créée avant le marqueur n’en a pas : une section est réécrite quand elle se lit comme le modèle l’écrit, l’Objective et les Constraints (du texte libre, dont on ne distingue pas une modification) sont
toujours réécrits, l’ancien texte étant cité, et une section qui contient autre chose est retenue. La réécriture ajoute le marqueur.

**Ce que décide le statut.** Seul le premier statut de `workflow.statuses` (Backlog avec le préréglage Solo) se lit comme « rien n’a commencé » :

| La Story est…                                                                                   | `resync-story`…                                                                                                                    |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| dans le premier statut, ou absente du board                                                     | réécrit les parties que le SRS a écrites, retient les autres, et met à jour le label de complexité (voir plus bas)                 |
| ouverte dans tout autre statut (In progress, AI testing, … un nom que le workflow ne liste pas) | n’y écrit rien et poste un commentaire qui dit ce que la page de la FR dit maintenant                                              |
| fermée                                                                                          | la nomme dans la sortie et n’y touche pas. L’amendement d’un travail livré passe par un ticket `srs:update` et `spawn --amendment` |

Sans `workflow.statuses` dans le manifest, il n’y a pas de premier statut à nommer : seule une Story absente du board est réécrite, les autres reçoivent un commentaire, et l’exécution le signale.

**La trace.** Chaque changement est consigné dans un commentaire du ticket **avant** l’écriture du corps, avec le texte avant et après. Le commentaire s’ouvre par `<!-- sf-srs-story-sync: … -->`, un
jeton par changement ; le dernier commentaire d’un mainteneur (`OWNER`, `MEMBER` ou `COLLABORATOR` : le dépôt peut être public) qui contient tous les jetons d’une exécution fait qu’une seconde
exécution ne poste rien. Le ticket est relu juste avant l’écriture et refusé s’il a changé entre-temps.

**Le label de complexité** n’est remplacé que dans le premier statut, et seulement tant qu’il est ce que le SRS a proposé en dernier : un label que le développeur a changé est conservé. Il est posé
quand la Story n’en a pas. Une Story sans marqueur ne garde pas trace de ce qui a été proposé : son label est remplacé et le commentaire le dit. Après le premier statut, le commentaire nomme le
nouveau niveau et l’appel `workflow-cli.sh retag`.

**Quelle Story.** Le board est interrogé pour trouver le ticket qui porte la page de la FR, comme le fait `spawn`. Deux tickets ouverts sortent avec le code `2` : `--ticket <n>` désigne celui à
remettre en phase, évite la recherche (qui peut avoir quelques minutes de retard sur un ticket neuf), et est refusé si ce ticket ne lie pas la page de la FR ou s’il est la Story d’un amendement. Un
ticket fermé comme non planifié est ignoré.

Toute lecture et toute écriture de ticket passent par `workflow-cli.sh` (`get-ticket <n> --json`, `edit-ticket <n> [--title <title>] [--body-file -]`, `comment <n> -` et `retag <n> <level>`), les
textes arrivant sur l’entrée standard. Quand l’adaptateur ne déclare pas une commande nécessaire, l’exécution sort avec le code `2` avant sa première écriture et la nomme. Le code `5` couvre un board
ou un SRS illisible ; le code `6` est une écriture interrompue, avec `applied` et `pending` dans la sortie, et relancer la commande la termine sans reposter le commentaire.

**Avec Jira**, la même commande marche, à ces différences près :

- Une Story que personne n’a touchée n’a rien à changer, même si Jira rend son texte écrit autrement (`- item` pour `* item`) : les deux textes sont comparés tels que Jira les rend.
- Une Story dont la description contient ce que Markdown ne sait pas dire (une image, une mention, un panneau…), des marques de Markdown que quelqu’un a tapées dans Jira, ou deux listes qui se
  suivent, n’est pas réécrite, car cela le détruirait. Elle ne l’est pas non plus quand la réécriture retirerait une mise en forme que quelqu’un a donnée au texte (de l’italique, une couleur, un
  paragraphe centré). Elle reçoit le commentaire, avec cette raison, quel que soit son statut.
- L’exécution demande à Jira s’il accepte le nouveau texte avant de poster le commentaire. Un texte trop long, ou qui ouvre un bloc de code sans jamais le fermer, sort avec le code `2`, sans rien
  écrire. Une Story qui a quitté le premier statut n’a besoin que du commentaire, et le reçoit.
- Les mots tapés sous la dernière ligne d’une Story, le marqueur de synchronisation, ou sur cette ligne, sont gardés. Une réécriture les met à la fin de la section du dessus, que chaque remise en
  phase suivante laisse alors telle quelle.
- Le texte n’est écrit que tant que le ticket est tel que l’exécution l’a lu. Jira n’a pas de verrou, donc un cas demeure : voir [modifier un ticket](/fr/skills/tool-skills#modifier-un-ticket).
- Jira ne dit pas qui maintient un projet : un commentaire de remise en phase y vaut donc trace quand une personne qui a un compte Atlassian l'a écrit. Ceux d'un compte d'application ne comptent pas :
  n'utilisez pas son jeton.

```json
{
  "kind": "resync-story",
  "frId": "FR-AEX-014",
  "frPage": "https://www.notion.so/…",
  "dryRun": true,
  "stories": [
    {
      "number": "1017",
      "state": "OPEN",
      "boardStatus": "Backlog",
      "mode": "rewrite",
      "modeReason": "in the \"Backlog\" status, the first of the workflow",
      "sections": [
        { "field": "objective", "heading": "Objective", "outcome": "would-rewrite" },
        { "field": "criteria", "heading": "Acceptance Criteria", "outcome": "held", "reason": "edited since the last sync" },
        { "field": "specs", "heading": "Specifications", "outcome": "unchanged" }
      ],
      "complexity": { "label": "complex", "proposed": "low", "action": "replace" },
      "body": { "status": "would-write" },
      "comment": { "status": "would-post" }
    }
  ]
}
```

### Générer des tickets

L'option `--milestone` de `spawn` **déclare la release dans laquelle ces tickets seront livrés** : le milestone est créé ou réutilisé, la page de version lui est associée et les Stories de
l'exécution, créées ou réutilisées, le rejoignent. Un Epic créé par l'exécution le rejoint aussi. Un Epic qui existe déjà, passé avec `--ticket` ou retrouvé d'une exécution précédente, garde son
milestone : un Epic peut couvrir plusieurs releases, et seules ses Stories en portent une. Le dry run l'annonce, et depuis la 1.3.0 `spawn` ne déplace plus l'Epic
([#1119](https://github.com/DiamondForgeFr/SaasFoundryAI/issues/1119)).

L'option `--complexity <niveau>` de `spawn` étiquette chaque Story créée dont la page FR n'indique pas de complexité (`bug`, `low`, `medium` ou `complex`) ; la complexité de la page FR l'emporte. Le
résumé liste les Stories restées sans complexité, que le workflow refuse de sortir du Backlog.

`--version` accepte le titre de la version, l’identifiant de sa page avec ou sans tirets, ou son URL, en `www.notion.so` comme en `app.notion.com`.

Avant de créer quoi que ce soit, `spawn` cherche dans le dépôt les tickets qui portent déjà chaque FR, trois FR par recherche GitHub. GitHub autorise 30 recherches par minute ; quand une recherche
atteint cette limite, `spawn` attend 60 secondes puis réessaie, jusqu’à trois fois. La variable `SF_SEARCH_RATE_LIMIT_WAIT` (en secondes) change cette attente. Avec Jira, dont la recherche ne montre
un nouveau ticket qu’après un certain temps, voyez [les Stories du SRS](/fr/skills/tool-skills#les-stories-du-srs).

Un seul `spawn` à la fois écrit dans un clone, worktrees compris : un second s’arrête avec le code `10`, ne crée rien et nomme le verrou, `saasfoundry/srs-spawn.lock` dans le dossier Git. Le verrou
d’une exécution tuée est repris ; si le message revient alors qu’aucun `spawn` ne tourne, supprimez les fichiers qu’il nomme. Un essai avec `--dry-run` ne prend pas de verrou, et un verrou ne dit rien
d’un autre clone : ne générez pas une même version depuis deux clones en même temps.

`spawn` réutilise le ticket qui porte déjà la page canonique d’une FR, avec ou sans `--reconciliation-plan`. Un ticket fermé est réutilisé tel quel et jamais rouvert, un ticket fermé comme « not
planned » (la façon de fermer un doublon) est ignoré, et une FR sans ticket est créée. Deux candidats pour une même FR, un ticket dont le titre nomme l’identifiant de la FR mais qui pointe vers une
autre page, ou un candidat qui appartient à un autre parent, arrêtent l’exécution avec le code `10` avant que quoi que ce soit ne soit écrit. Un identifiant de FR qu’une Story cite seulement dans son
corps, comme une FR voisine de la même version, n’en fait pas une candidate. Sans `--ticket`, l’Epic de version ouvert qu’une exécution précédente a créé est adopté au lieu d’être recréé : `spawn` le
reconnaît au lien vers la page de version qu’il a écrit dans le corps de l’Epic, puis à son titre `<feature> - <version>`, si bien qu’une page de version renommée entre deux exécutions garde son Epic.
Quand les Stories dépendent d’un Epic que `spawn` ne reconnaît pas, par exemple un Epic créé à la main, l’exécution s’arrête et nomme cet Epic : passez `--ticket <n>` si c’est bien celui de la
version.

#### Relancer spawn après l’ajout d’une FR

Ajouter une FR à une version déjà générée ne demande aucun plan de réconciliation : relancez le même `spawn`. Les Stories qui existent déjà sont signalées et laissées telles quelles, et seule la Story
de la nouvelle FR est créée, sous le même Epic. Une troisième exécution ne crée rien.

`--dry-run` le montre avant toute écriture. La première ligne compte les FR, `5 FR page(s): 1 new, 3 already ticketed`, la liste `•` ne nomme que les Stories que l’exécution crée, et chaque FR a sa
ligne : `exists #N, skipped`, `exists #N (closed), skipped`, `new`, ou `blocked — <raison>` (une FR bloquée fait aussi sortir le dry run avec le code `10`).
`exists #N, skipped (linked under the delivery parent)` signale une Story sans parent, qui rejoint l’Epic au lieu d’être recréée. Un doublon déjà créé se détache de son Epic avec
`workflow-cli.sh unlink-subtask <epic> <doublon>` ; fermez-le comme « not planned » et chaque `spawn` suivant l’ignore.

#### Générer l’amendement d’un ticket `srs:update`

Un ticket `srs:update` amende des FR qui ont déjà une Story : il ne demande aucun plan de réconciliation et ne crée pas une Story par FR. `--amendment` crée l’unique Story du ticket :

```bash
sf srs spawn --epic <feature> --amendment --drafting-ticket <n> [--fr <FR-A,FR-B>] [--version <title-url-or-id>]
             [--milestone <name>] [--complexity <level>] [--ticket <open epic>] [--dry-run]
```

`workflow-cli.sh transition-drafting <n> spawning --epic <feature> …` y aboutit pour un ticket `srs:update`. La Story s’intitule `SRS amendment #<n> — FR-A, FR-B (+k)` et se construit à partir des
lignes `Changed for #<n>` des pages FR ; sa première ligne est `<!-- sf-srs-amendment: #<n> -->`. Pour chaque FR, elle dit ce qui a changé et ce que la page dit maintenant : les critères amendés dans
un tableau, les critères retirés cités. `--fr` restreint la Story aux FR qu’il nomme.

- **Parent :** l’Epic de la version qui consigne le changement : `--version`, sinon la version dont « What changed in this version » a une ligne qui se termine par `(#<n>)`, sinon la version des FR
  amendées (si elles dépendent de plusieurs versions, code `2` : passez `--version`). Un Epic Done, celui de la version ou celui que nomme `--ticket`, n’est jamais rouvert : l’exécution sort avec le
  code `10`, et `--ticket <epic ouvert>`, ou consigner le changement sur une version ultérieure, est l’issue. Sans Epic, elle sort aussi avec le code `10` : générez d’abord la version.
- **Relance :** la Story dont le corps commence par le marqueur est réutilisée (deux Stories : code `10`), et une FR amendée après sa création est nommée dans la sortie, pour que vous l’ajoutiez à la
  main (`resync-story` remet en phase la Story générée depuis une FR, pas celle d’un amendement). Un `--fr` qui nomme une FR sans ligne `Changed for #<n>` sort avec le code `2`. Le marqueur est du
  texte brut et le dépôt peut être public : un ticket qui le porte n’est la Story que si un mainteneur l’a écrit, ou si le tableau de projet ou un Epic de la version le contient. Tout autre est nommé
  dans la sortie et ignoré.
- **Lectures :** les pages des versions d’abord ; leurs lignes `(#<n>)` nomment les FR, et seules ces pages FR sont lues. Quand aucune version ne liste le ticket, ou qu’une ligne ne nomme aucune FR,
  toutes les pages FR sont lues.
- **Options :** `--reconciliation-plan` et `--bypass-reason` sont refusés (la Story est toujours créée avec `spawned-from-srs`). `--milestone` ajoute la Story seule à la release ; l’Epic garde la
  sienne. `--complexity` vaut par défaut la plus haute des FR.
- **Scope seul :** un `update-epic` qui reformule un Scope ou une Business Value ne laisse aucune FR à livrer, donc aucune Story : le ticket qui le demande se livre à la main.

## Options communes

| Option              | Description                  | Valeur par défaut   |
| ------------------- | ---------------------------- | ------------------- |
| `--manifest <path>` | Fichier manifest à consulter | `.saasfoundry.json` |

## Codes de sortie

Toutes les actions partagent le même contrat. Un script peut donc réagir à la cause plutôt qu'au texte d'un message :

| Code | Signification                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`  | succès                                                                                                                                                       |
| `2`  | entrée incorrecte                                                                                                                                            |
| `3`  | backend absent                                                                                                                                               |
| `4`  | backend inconnu                                                                                                                                              |
| `5`  | erreur d'exécution, ou backend qui ne sait pas modifier une page                                                                                             |
| `6`  | écriture partielle ; la sortie contient un `rollbackHint`, ou pour `update-fr` `applied`, `pending` et `before` ; pour `resync-story` `applied` et `pending` |
| `7`  | écriture réussie, mais l'effacement de `pendingIngestion` a échoué                                                                                           |

Une option inconnue d'une action est une entrée incorrecte : l'action sort en `2` avant toute lecture ou écriture. `write` n'a pas de mode simulation : `sf srs validate --spec <path>` exécute, sans
backend, les contrôles que `write` fait avant de créer la moindre page.

## Exemples

```bash
# Le backend configuré est-il réellement joignable ?
sf srs validate
```

```bash
# Prévisualiser les tickets créés depuis cet Epic sans rien créer
sf srs spawn --epic https://notion.so/... --dry-run
```

```bash
# Ce que changerait la remise en phase de la Story d’une FR amendée, sans rien changer
sf srs resync-story --fr FR-AEX-014 --dry-run
```

```bash
# Mesurer en JSON l'écart entre spécification et code
sf srs eval --json --threshold 70
```

## Voir aussi

- [Module SRS](/fr/modules/srs) — installation et backends disponibles
- [Cycle de vie SRS](/fr/srs/lifecycle) — passage d'une page à un ticket
- [`sf status`](/fr/cli/sf-status) — vérifier si le module SRS est configuré
