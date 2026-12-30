# Intégration GitHub Projects

La compétence `sf-tool-github-projects` est l'adaptateur de référence du workflow SaaSFoundryAI v1. Elle relie les statuts, la complexité et les sous-issues natives à GitHub Projects V2 et GitHub
Issues.

GitHub Projects est le seul adaptateur qui couvre aujourd'hui tout le workflow v1. Le [contrat d'adaptateur](#le-contrat-d-adaptateur) dit quelles commandes un adaptateur possède, et les scripts du
workflow l'exigent. Jira déclare le sien et peut être choisi : les tickets suivent le workflow, jalons compris (voir
[ce qui marche aujourd'hui](/fr/skills/tool-skills#ce-qui-marche-avec-jira-aujourd-hui)). L'adaptateur Linear reste expérimental et ne peut pas encore être sélectionné. Notion fournit un backend SRS
complet, mais pas encore un adaptateur complet de suivi des tickets.

## Modèle de données

Deux axes indépendants structurent un ticket :

| Axe            | Emplacement                                          | Responsabilité                                   |
| -------------- | ---------------------------------------------------- | ------------------------------------------------ |
| **Statut**     | Champ à choix unique `Status` de Projects V2         | Phase du workflow configuré                      |
| **Complexité** | Label GitHub `complexity: bug\|low\|medium\|complex` | Profondeur de l'analyse, des tests et des revues |

Un statut n'est pas un label et la complexité n'est pas une colonne de phase. Leur indépendance permet de requalifier le risque sans déplacer le ticket.

## Prérequis

- Un tableau GitHub Projects V2 dont le champ `Status` contient les statuts du preset choisi.
- Les quatre labels de complexité. `sf new` les crée ; quand il n'a pas pu, `.claude/docs/github-labels.md` donne les commandes.
- `gh` authentifié avec les droits `project` et `repo`.
- `.saasfoundry.json` configuré avec l'URL du tableau et les branches.

Le preset d'équipe attend sept statuts et Solo en attend cinq ; tous deux possèdent des garde-fous complets. Un modèle personnalisé peut aligner le board avec les statuts du manifeste, mais son
parcours exige des documents et garde-fous écrits par l'équipe avant utilisation.

## Commandes de l'adaptateur

Toutes les interactions passent par `.claude/skills/sf-tool-github-projects/github-projects-cli.sh` :

| Commande                                                  | Rôle                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `create-ticket <type> <titre> [--body-file <fichier>]`    | Créer un ticket de premier niveau dans Backlog, typé et étiqueté en complexité        |
| `create-subtask <parent> <titre> [corps]`                 | Créer une sous-issue et établir sa relation native avec le parent                     |
| `create-epic <titre> [corps]`                             | Créer un Epic dans Backlog                                                            |
| `ensure-issue-types [--dry-run]`                          | Créer les types d'issue de `workflow.issueTypes` qui manquent                         |
| `status <ticket>`                                         | Lire le statut Projects V2                                                            |
| `update-status <ticket> <statut>`                         | Modifier le statut selon les options du tableau                                       |
| `set-complexity <ticket> <niveau>`                        | Remplacer le label de complexité                                                      |
| `get-complexity <ticket>`                                 | Lire le niveau actuel                                                                 |
| `get-ticket <ticket>`                                     | Lire le titre et le corps                                                             |
| `get-ticket <ticket> --json`                              | Le lire à neuf en JSON : corps, état, labels, statut du tableau, commentaires         |
| `edit-ticket <ticket> --title … --body-file <fichier\|->` | Réécrire son titre et son corps (le corps vient d'un fichier ou de l'entrée standard) |
| `comment <ticket> <fichier\|->`                           | Poster un commentaire depuis un fichier ou l'entrée standard                          |
| `create-pr <ticket> --draft`                              | Ouvrir ou réutiliser la PR brouillon de validation fonctionnelle                      |
| `draft-pr <ticket>`                                       | Remettre en brouillon une PR prête pour un nouveau test                               |
| `create-pr <ticket>`                                      | Créer ou préparer la PR pour la revue de code                                         |
| `create-pr <ticket> --base <branche>`                     | Ouvrir la PR vers cette branche (une ligne), pas vers la cible des PR                 |
| `milestone of <ticket>`                                   | Imprimer le titre de la milestone du ticket                                           |
| `milestone open-tickets <nom> --json`                     | Lister les tickets ouverts d'une milestone, pour la porte de milestone                |
| `list-incomplete-children <ticket>`                       | Lister les enfants qui ne sont pas `Done`                                             |

Les noms de statut sont résolus à partir du tableau et du manifeste ; ils ne doivent pas être codés en dur dans l'orchestration.

### Un ticket se crée par le workflow, pas par le board

On crée un ticket avec `.claude/skills/sf-workflow/workflow-cli.sh create-ticket | create-subtask | create-epic`, quel que soit l'outil de tickets (#1543). Avant de router vers l'adaptateur,
`workflow-cli.sh` applique les règles de création, qui vivent dans `ticket-rules.sh` à côté de lui et sont les mêmes pour tous les boards : la règle 8 (avec `tools.srs.backend` renseigné, un ticket
d'un type non exempté vient d'une page SRS rédigée, ou porte `--bypass-srs <raison>` ; les types exemptés sont `tools.srs.ticketGate.exempt`), ce qu'un ticket ne peut pas être (`--drafting`,
`--internal` et une nature sont confrontés entre eux) et la milestone qu'un enfant hérite de son parent. L'adaptateur écrit ensuite le board et rien d'autre : il ne lit pas le SRS, donc un board autre
que GitHub Projects reçoit les mêmes règles sans les recopier.

`github-projects-cli.sh create-ticket | create-subtask | create-epic`, lancé directement, ne crée rien : il sort en code `2` et affiche la commande `workflow-cli.sh` à lancer (dans un projet qui n'a
que ce skill d'outil, il dit d'installer le skill du workflow avec `sf update`). L'environnement que `workflow-cli.sh` pose pour cet appel (`SF_WORKFLOW_ROUTED`) n'est pas un secret ni une frontière
de sécurité ; il dit à un script que les règles ont tourné, et le hook de garde refuse un agent qui le pose, comme une variable de contournement, dans les formes qu'il lit (un fichier de script qui la
pose lui échappe). Un `workflow-cli.sh` ou un `ticket-rules.sh` illisible, ou un manifeste que les règles ne savent pas lire, sort en code `2` et ne crée rien : un garde-fou qui ne peut pas lire son
entrée n'est jamais ignoré. La fermeture d'un ticket (`update-status … Done`) et sa réouverture sur tout autre statut restent dans l'adaptateur.

Les quatre commandes de pull request de ce tableau (`create-pr`, `draft-pr`, `ready-pr` et `local-ci-gate`) sont celles de l'hébergeur du code, pas du board : elles passent par `github-pr-cli.sh`, et
`github-projects-cli.sh` ne fait que lui transmettre l'appel. Voir plus bas la section « Commandes de pull request : l'hébergeur du code, pas le board ».

### Un ticket qui appartient à une ligne

`workflow-cli.sh base-branch <ticket>` nomme la branche d'où un ticket part et que sa pull request vise : la branche de son stream, ou la ligne de sa milestone, sinon la cible des PR (voir
[Créer la branche d'un ticket depuis sa ligne](/fr/guide/workflow-system#creer-la-branche-d-un-ticket-depuis-sa-ligne)). `create-pr` la demande, puis passe la réponse à cet adaptateur par `--base`, et
l'adaptateur ouvre la pull request vers cette branche. L'adaptateur ne décide pas des lignes : il ouvre vers la branche qu'on lui donne. Une pull request de release ignore `--base` et va vers la
branche de release, et une pull request de livraison refuse la branche de release comme base. `milestone of <ticket>` est la seule lecture dont la CLI du workflow a besoin du tableau pour cela.
`milestone list --json`, que lit `sf workflow line list`, est l'autre : un outil de tickets qui ne répond à aucune des deux laisse chaque ticket sur la cible des PR, avec un avertissement.

### Une ligne qui attend sa milestone

`sf workflow line gate` pose au tableau une troisième question, `milestone open-tickets <nom> --json` : les tickets ouverts de la milestone, en tableau JSON de `{ticket, title, url, parent}` (`url` et
`parent` valent `null` quand il n'y en a pas, et une pull request n'est jamais listée). L'adaptateur répond avec la liste entière ou pas du tout. Une milestone inconnue, un appel en échec et une liste
plus courte que le compte de tickets ouverts de la milestone elle-même (l'index d'issues de GitHub peut avoir du retard) sortent avec le code 1 sans rien sur stdout, et la porte refuse alors : un
projet qui a des milestones ne passe jamais sur une liste qu'il n'a pas pu lire. Un outil de tickets sans milestones répond à `milestone` par le code de sortie 2, et toutes les lignes sont libres.
`ready-pr` d'un ticket de release lance lui-même la porte ; les règles sont dans [La porte de la milestone](/fr/guide/workflow-system#la-porte-de-la-milestone).

### Commandes PR sur une branche nommée par l'hôte

`create-pr`, `ready-pr` et `draft-pr` travaillent sur la branche du ticket : celle que `workflow.branchNaming` donne pour ce ticket (`feature/{N}-…` ou `fix/{N}-…`, ou la convention de release pour un
ticket de release). C'est la branche courante dès qu'elle respecte la convention, et rien ne change alors.

Un agent délégué lancé avec `isolation: "worktree"` de Claude Code est sur une branche que l'hôte a nommée, `worktree-agent-<id>`, et y pousse son travail vers la branche du ticket :

```bash
git push origin HEAD:feature/42-add-export
.claude/skills/sf-workflow/workflow-cli.sh create-pr 42 --draft
```

`create-pr` accepte ce checkout quand **origin porte la branche du ticket sur le commit du `HEAD` local** : le travail est poussé en entier, et la pull request contient exactement ce qui est extrait.

- **Sans `--head`**, la CLI cherche sur origin les branches feature ou fix du ticket qui pointent sur `HEAD`. Une seule est utilisée, et la commande affiche une ligne qui dit laquelle. Aucune, ou
  plusieurs, est refusée par une erreur qui nomme `--head`. Les branches de release ne sont jamais cherchées : elles ne portent pas de numéro de ticket.
- **Avec `--head <branche>`**, la branche est celle qui est nommée. Elle doit respecter le `branchNaming` du ticket (une branche de release est permise là où la commande permet une pull request de
  release), et origin doit la porter sur `HEAD`. C'est la sortie quand plusieurs branches sont sur `HEAD`.

Tout le reste est refusé, et le message dit pourquoi : une branche absente d'origin, une branche poussée mais en retard sur `HEAD` (pousser de nouveau : `git push origin HEAD:<branche>`), et la
branche d'un autre ticket, même sur `HEAD`. Une pull request n'est jamais promue depuis une branche qui n'est pas prouvée être le travail extrait, donc la branche d'un autre développeur ne peut pas
être prise par erreur.

À partir de là, la branche est celle du ticket. `create-pr` ne pousse rien, puisqu'origin la porte déjà, et ouvre la pull request depuis cette branche (`gh pr create --head`). Le rattachement au
tableau, la ligne `Resolves #<ticket>`, la branche de base et les garde-fous sont ceux de n'importe quelle branche de ticket.

### `ready-pr` et `draft-pr` depuis le checkout principal

En livraison déléguée, la session change l'état brouillon de la pull request d'un ticket depuis le checkout principal, sur la branche de travail, alors que la branche du ticket vit dans le worktree de
l'agent. Inutile d'entrer dans ce worktree :

```bash
# Sur develop, dans le checkout principal
.claude/skills/sf-workflow/workflow-cli.sh ready-pr 42
.claude/skills/sf-workflow/workflow-cli.sh draft-pr 42 --pr 123
```

Quand la branche courante n'est pas celle du ticket, `ready-pr` et `draft-pr` ne regardent pas le `HEAD` local. Elles trouvent la pull request sur GitHub :

- **Sans option**, la seule pull request ouverte de ce dépôt dont la branche de tête respecte le `branchNaming` du ticket (feature ou fix) est utilisée, et la commande affiche une ligne qui la nomme.
  Si aucune ne correspond, la commande refuse. Plusieurs sont refusées avec la liste des candidates (`#123 (feature/42-…), #124 (fix/42-…)`) : en choisir une avec `--pr <numéro>`.
- **Avec `--pr <numéro>`**, la pull request est celle qui est nommée. Sa branche de tête doit tout de même respecter la convention du ticket, sauf si la pull request résout le ticket (voir plus bas).
- **Avec `--head <branche>`**, la pull request ouverte de cette branche est utilisée.

Le commit de tête de la pull request doit être celui qu'origin porte pour sa branche, et c'est ce commit que vérifie la porte de CI locale. Sur la branche du ticket elle-même, rien ne change : le
`HEAD` local, origin et la pull request doivent concorder. L'axe de nature reste appliqué par `update-status` : le passage en In review exige toujours une pull request sortie du brouillon, et Human
testing une pull request en brouillon.

### Une pull request qui livre plusieurs tickets

Une pull request peut livrer plusieurs tickets, par exemple les stories d'une même Epic. Son corps porte alors une ligne par ticket, chacune exactement `Resolves #<ticket>` :

```markdown
Resolves #170 Resolves #171 Resolves #172
```

Un ticket sans pull request à lui trouve celle-ci : une pull request ouverte de ce dépôt, depuis la branche d'un autre ticket, vers la cible des PR, dont le corps nomme le ticket sur une telle ligne
ou que GitHub lui relie comme référence de fermeture. La branche propre du ticket l'emporte toujours. C'est vrai pour `ai-status`, `ready-pr`, `draft-pr` et `local-ci-gate`, pour le garde-fou d'état
de PR de Human testing et In review, pour le garde-fou de PR fusionnée de Done, et pour le garde-fou des commits poussés d'AI testing, qui vérifie alors la branche de cette pull request. Une ligne qui
ne fait que mentionner le ticket (`See #171`), un fork ou une pull request vers une autre branche ne comptent pas. Deux pull requests qui résolvent toutes deux le ticket sont deux pull requests
ouvertes de ce ticket (voir « Plusieurs pull requests ouvertes pour un même ticket » plus bas).

`sync-pr-review` fait avancer chaque ticket que la pull request résout : les références de fermeture vérifiées par GitHub sur une pull request vers la branche par défaut, les lignes `Resolves` vers
toute autre cible. Quand il ne peut pas faire avancer l'un d'eux, il fait quand même avancer les autres et termine par une ligne par ticket qui en donne la cause ; la vérification échoue alors. Le
même ticket sur deux lignes `Resolves` est refusé.

Une fusion ne saute jamais la revue. Quand le ticket d'une pull request fusionnée n'est pas In review, rien ne bouge et la vérification reste verte, avec un avertissement sur l'exécution qui donne le
statut du ticket. Il ne donne aucune commande : la suite est la décision du développeur.

Avec GitHub Projects, le job qui la lance, `.github/workflows/pr-review-sync.yml`, vient avec le workflow. Avec Jira, il n'est installé que si vous le demandez, car il lui faut un jeton Jira dans les
secrets de GitHub : voir [Les pull requests qui déplacent les tickets](/fr/skills/tool-skills#les-pull-requests-qui-deplacent-les-tickets), qui dit aussi ce que chaque résultat d'une exécution vous
demande. Sans le job, déplacez les tickets avec `update-status`.

Sur un board qui garde une trace des passages contrôlés, comme Jira, la synchronisation refuse un ticket que quelqu'un d'autre a déplacé. Quand le ticket est déjà là où elle le mène et que seule sa
trace est en retard (elle porte encore le statut précédent), une autre exécution du workflow est peut-être en train de le déplacer : la synchronisation le relit pendant environ 7 secondes avant de
refuser. Dans le journal d'une vérification de pull request, que tout le monde peut lire dans un dépôt public, les enfants qui gardent un parent ouvert sont nommés par leur clé et leur statut, sans
leur titre, sauf si le board est GitHub Projects. Les clés et les noms des statuts y restent.

### Une pull request empilée sur une autre branche

La pull request propre d'un ticket se retrouve par sa branche de tête (`feature/{N}-…` ou `fix/{N}-…`), **quelle que soit la branche qu'elle vise**. Une pull request empilée sur la branche d'un autre
ticket, ou vers un flux de travail, vise cette branche plutôt que la cible des PR, et reste l'unique pull request du ticket : `ai-status`, `ready-pr`, `draft-pr`, `local-ci-gate`, `create-pr` (qui la
réutilise au lieu d'en ouvrir une seconde), le garde-fou d'état de PR de Human testing et d'In review, et la vérification de PR ouverte du garde-fou de Done la trouvent toutes.

Deux choses restent refusées : une pull request d'un autre dépôt, et la pull request d'une branche de livraison vers la branche de release. Le garde-fou de PR fusionnée exige une fusion dans la cible
des PR, là où le travail doit arriver, ou dans la ligne propre du ticket (voir [Done et revue sur une ligne](/fr/guide/workflow-system#done-et-revue-sur-une-ligne)), et une pull request qui ne fait
que résoudre le ticket depuis la branche d'un autre ticket (voir plus haut) doit toujours viser la cible des PR.

### Plusieurs pull requests ouvertes pour un même ticket

Un ticket dont le travail est découpé en pull requests empilées, ou qui a une pull request de suite, en a plusieurs ouvertes à la fois. `update-status` les vérifie toutes :

- **In review** exige que chacune soit sortie du brouillon. Un refus nomme les brouillons : `Still a draft: #124 (feature/42-part-two)`.
- **Human testing** exige que chacune soit un brouillon, et lance la porte de CI locale sur chaque tête (`local-ci-gate <ticket> --pr <numéro>`, une fois par pull request). Un refus nomme chaque pull
  request dont la porte n'est pas verte.
- Une pull request dont l'état de brouillon ne peut pas être lu refuse le passage et est nommée.

Les commandes qui agissent sur une pull request ne devinent pas : `ready-pr`, `draft-pr` et `local-ci-gate` prennent `--pr <numéro>` pour en choisir une, et `ai-status`, qui publie sur la tête d'une
seule pull request, refuse tant qu'il en reste plusieurs. Deux pull requests RC ouvertes qui ferment un même ticket de release restent refusées comme ambiguës.

### Un ticket de release

Un ticket de release est livré par sa branche RC (`workflow.branchNaming.release`, `rc-{version}` par défaut) et par la pull request de cette branche vers la branche de release. Le titre de la pull
request nomme le ticket (`chore(#42): release v1.0.0`) et son corps porte une ligne qui est exactement `Closes #42`. Déplacez le ticket tant que la branche et la pull request existent :

| Passage         | Moment                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| **In progress** | La branche RC est créée                                                                                                                  |
| **AI testing**  | La branche RC est poussée                                                                                                                |
| **In review**   | La pull request RC est prête ; `sync-pr-review` fait le passage quand le ticket est en AI testing et n'a pas à passer par Human testing  |
| **Done**        | La RC est fusionnée avec un merge commit, et la branche de release est refusionnée dans la branche de travail avec un autre merge commit |

Fusionnez la pull request de synchronisation avec `gh pr merge <N> --merge`. Nommez la méthode : le bouton GitHub garde la dernière utilisée, et un rebase ou un squash d'arbres identiques ne fusionne
rien, alors que GitHub affiche la pull request comme fusionnée. Le garde-fou de Done ignore une telle pull request, et en exige exactement une dont le merge commit a deux parents et porte le commit de
release. La vérification `sync-review` ignore cette pull request une fois fusionnée, et sa notice dit pourquoi : sa tête est la branche de release, qui ne nomme aucun ticket et n'en livre aucun.

Une branche RC ne porte pas de numéro de ticket : elle ne compte donc que pour le ticket auquel elle est liée, celui que nomme sa pull request vers la branche de release (titre et ligne `Closes`), ou,
tant qu'elle n'a pas de pull request, celui que nomment ses propres commits (`chore(#42): release v1.0.0` ; les commits que la branche de travail ou de release a déjà ne comptent pas, pas plus que les
tickets des pull requests fusionnées dans la branche RC elle-même, dont les correctifs tardifs appartiennent à leurs propres tickets). Plusieurs branches RC peuvent être sur origin en même temps, et
une branche RC ne tient jamais lieu de la branche d'un autre ticket. Une branche RC liée au ticket parmi d'autres (un titre et une ligne `Closes` qui divergent, des commits de deux tickets), ou dont
GitHub ne renvoie pas les pull requests, refuse le passage quand le ticket n'a pas d'autre branche. Quand plusieurs pull requests de release ferment le ticket (deux ouvertes à la fois, ou deux
fusionnées dans la même seconde), celle dont le titre le nomme est retenue ; deux qui le nomment toutes deux sont toujours refusées.

Quand le ticket n'a pas été déplacé à temps, la branche RC est déjà supprimée : il n'y a plus rien à pousser, et aucune pull request ne peut être ouverte. Les garde-fous d'AI testing et d'In review
acceptent alors sa pull request RC **vérifiée fusionnée dans la branche de release** : une pull request de ce dépôt dont le merge commit a deux parents, garde la tête de la RC et son arbre, nomme le
ticket et se trouve sur la branche de release, sans autre pull request du ticket encore ouverte. Un checkout qui porte d'autres travaux, une réponse de GitHub en échec ou malformée, et toute ambiguïté
refusent comme avant. Human testing exige toujours un brouillon ouvert : sur le parcours Team, un ticket de release en retard a donc besoin du label `nature:internal`, qu'il vous revient d'ajouter.

### Le travail se reconnaît à son contenu

Un rebase donne au même travail de nouveaux identifiants de commit, et un squash livre un ticket en un seul commit nouveau. Une vérification qui demande si un commit est un ancêtre d'une branche lit
alors le travail rebasé ou squashé comme absent : une release livrée, un ticket fusionné dans une ligne puis rebasé sur la branche de travail, une ligne synchronisée avec `sync rebase`. Toute
vérification qui compare ce qu'une branche a et ce qu'une autre n'a pas lit donc le **contenu**, l'ascendance d'abord parce qu'elle est exacte et gratuite :

- **Les commits** sont comparés par identité de patch (`git cherry`, `git rev-list --cherry-pick`), que conservent un rebase et un cherry-pick.
- **Un ticket** est sur une branche quand chacune de ses pull requests fusionnées, vers n'importe quelle base (une ligne comprise), l'est : par ascendance, par identité de patch de son merge commit,
  par l'ascendance que donne GitHub lui-même pour un commit que ce clone ne peut pas récupérer, ou par le patch de son contenu fusionné parmi ce que la branche a commité depuis la fusion.

Les vérifications qui s'en servent :

| Vérification                                  | Ce qu'elle demande                                                                                                                                     |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ticket de release, AI testing et In review    | Le merge commit de la release est sur la branche de release, ou chaque commit qu'il apporte y a un équivalent de patch (la comparaison GitHub d'abord) |
| Ticket de release, Done (la synchronisation)  | La même chose pour la fusion de la branche de release dans la branche de travail                                                                       |
| Le ticket d'une branche RC, sans pull request | Les commits qu'aucune base n'a, par identifiant ou par contenu, nomment le ticket, moins les tickets des pull requests fusionnées dans la branche RC   |
| Garde-fou des commits poussés, AI testing     | La tête reste exacte (la porte de CI locale vérifie ce commit) ; le diagnostic distingue une branche réécrite d'une branche qu'origin a dépassée       |

Le garde-fou des commits poussés dit `git push --force-with-lease=<branche>:<commit d'origin>` au lieu de « intégrez origin d'abord » quand chaque commit de la copie d'origin est dans le checkout sous
d'autres identifiants : la branche a été rebasée ici, et intégrer origin dupliquerait chacun de ces commits. Le bail est épinglé au commit que le garde-fou a vu : le push de personne d'autre n'est
perdu.

Deux commandes en lecture seule montrent le résultat, et aucune permission d'agent n'est demandée pour elles :

```bash
# Le travail du ticket 42 est-il sur la branche de travail (ou sur la branche nommée) ? Sortie 0 présent, 1 absent, 2 indécidable
.claude/skills/sf-workflow/workflow-cli.sh work-present 42
.claude/skills/sf-workflow/workflow-cli.sh work-present 42 release/1.6
# Combien de commits de la ligne précédente cette ligne n'a-t-elle pas, par contenu et par identifiant de commit ?
.claude/skills/sf-workflow/workflow-cli.sh content-behind release/1.6 release/1.5
```

Une réponse est oui, non ou indécidable, et un garde-fou refuse sur les deux dernières. Un clone superficiel est approfondi (`--shallow-since` la plus ancienne fusion, sinon `--unshallow`) et refusé
quand il ne peut pas l'être. Trois limites : un rebase dont le conflit a été résolu à la main change le patch et se lit comme absent ; un squash qui livre plusieurs tickets ne correspond qu'aux
tickets que sa pull request résout (une ligne `Resolves #<ticket>` chacun) ; une comparaison GitHub qui ne répond pas reste un refus.

Les pull requests fusionnées sont lues sur le dépôt, jusqu'à 1 000 : une liste pleine peut ne pas contenir celle du ticket, et se lit comme indécidable, jamais comme « aucune ». Un appelant qui les a
déjà lues, comme le fait `sf workflow line move` avec `ticket-facts`, les passe avec `--merged-from <fichier>` (le `mergedPullRequests` de cette commande) : aucune n'est alors listée à nouveau.

### La porte de la pull request prête

Une pull request ouverte pour la revue (`create-pr` sans `--draft`), rendue prête (`ready-pr`) et un ticket passé en **Human testing** exigent que **la vérification que le placement exécute** soit
verte sur le commit de tête exact de la pull request. Un brouillon s'ouvre toujours tôt et l'attend. L'endroit où cette vérification tourne est `ci.placement.prReady` de `.saasfoundry.json`
(`sf ci placement` le montre, [`sf ci`](/fr/cli/sf-ci#placement) le règle), et la porte le lit : la règle et le refus nomment donc toujours la vérification que le projet exécute vraiment. La commande
garde son nom, `local-ci-gate`.

| `ci.placement.prReady`                                                         | La porte lit                                                    | Un statut ou une vérification compte quand                                             | Un refus nomme                                                                |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `local`, ou rien d'enregistré                                                  | Les statuts locaux (ci-dessous)                                 | Il a été publié depuis cet ordinateur, ou depuis la cible que `ci.overflow` déclare    | Le placement et `molten ci run <branche>`, ou la suite du projet              |
| Une machine pilotée par un exécuteur (`via` absent, ou `executor`)             | Les mêmes statuts                                               | L'exécuteur l'a publié depuis cette machine (`ran on <label>`)                         | La machine et la commande qui y lance les jobs                                |
| `github`, ou une machine enregistrée comme runner auto-hébergé (`via: runner`) | Les vérifications obligatoires de la branche de base sur GitHub | GitHub la rapporte verte pour le commit de tête exact, et une exécution qui l'a validé | Le placement, la vérification et `gh workflow run <workflow> --ref <branche>` |

**Le workflow de GitHub suit le même placement.** Le workflow que génère le harnais (`.github/workflows/test.yml`) ne porte que la validation que le placement met sur GitHub, et `sf ci generate`
l'écrit ([Définitions](/fr/cli/sf-ci#definitions)). Avec la vérification sur cet ordinateur ou sur une machine qu'un exécuteur pilote, GitHub n'en lance rien et le job `CI / Local statuses` attend les
statuts que la porte lit ; avec `github`, ou une machine enregistrée comme runner auto-hébergé, GitHub valide et la porte lit ses checks requis. Une vérification n'est jamais aux deux endroits, et une
PR d'un fork est toujours validée sur des runners hébergés par GitHub.

**La porte interroge le lecteur du placement, pas le manifeste seul.** Le manifeste garde la valeur qui a été enregistrée, et le lecteur (`sf ci placement --json`) est celui qui lui applique les
contraintes de la CI. Le script lance cette commande dès que `.saasfoundry.json` a un bloc `ci` (sans lui, la vérification tourne là où elle tournait avant le placement, et rien n'est demandé). Tant
que le lecteur signale que le placement enregistré de la vérification ne tient plus face aux contraintes (une machine qui n'est plus de confiance, une vérification qu'aucune ressource ne peut porter :
une anomalie d'état `state` de `sf ci placement` sur `ci.placement.prReady`), la porte refuse, nomme ce que dit le lecteur et comment le corriger, et ne lit ni statut ni vérification : elle ne devine
pas où la vérification devait tourner. Une anomalie `state` sur un autre type de travail, ou sur les pull requests d'un fork (`ci.placement.forkPullRequests`, que la porte ne sert jamais), ne l'arrête
pas.

```text
✗ The pull-request-ready check cannot be checked on 3f2a9c1e (feature/42-work, PR #123): the placement recorded in .saasfoundry.json no longer holds against the constraints of the CI.
    ci.placement.prReady is "mac-mini", which a constraint refuses (secrets-trusted: this work needs secrets, and mac-mini is not trusted): the pull-request-ready check runs on github.
      Set ci.placement.prReady to github in .saasfoundry.json, or choose where the work runs with sf ci policy set fixed <resource>.
  Run sf ci placement to see where each kind stands: the gate does not guess where the check was meant to run.
```

Un `prReady` inutilisable (pas une chaîne, pas une ressource déclarée, une machine qui ne tient pas, un `ci` ou un `ci.placement` qui n'est pas un objet) se replie sur cet ordinateur avec une ligne
d'avertissement, et `sf ci placement` dit pourquoi. Un projet qui n'enregistre rien tourne comme avant le placement : les statuts de cet ordinateur, chaque ligne que la porte affichait inchangée.
`--skip-local-ci "<raison>"` saute la porte placée quel que soit son mode, est tracé sur la pull request et reste à appliquer par le développeur.

**La porte refuse par défaut quand le lecteur ne peut pas être interrogé.** Aucune CLI trouvée, une commande qui échoue, une réponse que la porte ne connaît pas : les statuts locaux sont la preuve la
plus faible, puisque n'importe quel checkout peut les publier, donc la porte ne s'y replie que si le manifeste lui-même place la vérification sur cet ordinateur (`ci.placement.prReady`, sinon
`ci.policy.resource`, vaut `local` ou est absent), avec une ligne d'avertissement. Tout le reste (GitHub, une machine, une valeur qui n'est pas un nom) est refusé, et le refus nomme où le manifeste
place la vérification et comment rendre la CLI lisible.

```text
✗ The pull-request-ready check cannot be checked on 3f2a9c1e (feature/42-work, PR #123): .saasfoundry.json puts it on github (ci.placement.prReady, else ci.policy.resource), and the placement could not be read.
    sf ci placement --json failed
  The gate does not fall back to the local statuses here: any checkout can publish them, and the manifest does not say the check runs on this computer.
  Make the CLI readable: run npm ci (node_modules/.bin/saasfoundryai) or put saasfoundryai on the PATH, and check that sf ci placement --json answers in this checkout.
  Or place the check on this computer: sf ci policy set fixed local.
```

**Une pull request venue d'un fork n'atteint jamais la porte.** Son code vient de l'extérieur du projet : il ne tourne jamais sur cet ordinateur ni sur une machine prêtée à la CI, quoi que dise
`ci.placement.prReady`. Une pull request de livraison vient de ce dépôt, et `ready-pr`, `draft-pr` et `local-ci-gate` s'arrêtent sur une autre (`delivery PR must come from this repository`) avant de
lire le moindre statut ou la moindre vérification. Aucune preuve publiée depuis cet ordinateur ou depuis une machine prêtée n'est lue pour elle.

**Les instructions de l'agent disent ce que la porte lit.** Le statut AI testing (`3-ai-testing.md` en Solo, `4-ai-testing.md` en équipe) tient les deux étapes de cette vérification entre les
marqueurs `<!-- saasfoundry:ci-rules:start -->` et `<!-- saasfoundry:ci-rules:end -->`, et `sf agents refresh` les écrit pour le placement enregistré, dans la copie du projet
(`.claude/skills/sf-workflow/statuses/`) et dans la copie partagée (`.agents/skills/sf-workflow/statuses/`).

| `ci.placement.prReady`                                              | Les étapes disent à l'agent de                                                                                                                                                                                  |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `local`, ou rien d'enregistré                                       | Lancer le pipeline local et publier les statuts locaux : le texte que le modèle livre, octet pour octet                                                                                                         |
| Une machine pilotée par un exécuteur                                | Faire de même, en disant d'abord que seul compte un statut qui y a tourné (`ran on <label>`)                                                                                                                    |
| `github`, ou une machine enregistrée comme runner                   | **Attendre la vérification de pull request prête sur GitHub**, ne lancer aucun pipeline local pour elle et ne publier aucun statut ; démarrer une exécution qui valide la tête, puis la suivre (`gh run watch`) |
| Un placement enregistré qui ne tient plus (anomalie d'état `state`) | Ne rien lancer à sa place et prévenir le développeur : la porte refuse toute tête tant que `sf ci placement` signale une anomalie `state`                                                                       |

Les étapes d'une vérification sur GitHub disent aussi que l'exécution `pull_request` d'un brouillon ne compte pas, donc que l'exécution à attendre est une exécution démarrée avec
`gh workflow run <workflow> --ref <branche>`, qu'une pull request venue d'un fork tourne toujours sur des runners hébergés par GitHub, et que la porte refuse par défaut quand le placement ne peut pas
être lu, sauf si `.saasfoundry.json` place la vérification sur cet ordinateur. Un placement inutilisable est dit tel, et la vérification est traitée comme placée sur cet ordinateur, ce que fait la
porte. Quand les tests de l'agent pendant le codage ne sont pas sur cet ordinateur (`ci.placement.agentTests`), les étapes disent où ils tournent. Seul le label d'une ressource déclarée est écrit dans
le texte, jamais une autre valeur du manifeste.

`sf ci policy set` dit quels documents un `refresh` met à jour une fois le placement enregistré (`instructionsStale` dans son `--json`). Un document sans marqueurs, comme une copie écrite par une
version plus ancienne, reste tel quel et est signalé quand le placement n'est pas celui par défaut : `sf update` apporte les marqueurs. Quel que soit le placement, l'étape qui les précède envoie les
exécutions complètes d'un agent délégué par `sf ci queue run --ticket <n> --`.

#### Les statuts locaux

Placée sur cet ordinateur, ou sur une machine qu'un exécuteur pilote, la vérification lit des statuts qui viennent de l'une de trois sources, dans cet ordre, et le refus nomme celle qui s'applique
ainsi que la commande à lancer :

1. **Le manifeste** : `workflow.localCi.requiredStatuses`, écrit par `sf workflow set-local-ci`. Il l'emporte toujours. Une liste vide (`--none`) est un « ce projet n'a pas de CI locale » délibéré :
   la porte affiche un avis et ne vérifie rien.
2. **Un pipeline Molten** : la clé étant absente, `.molten/project.json` déclare au moins un job dans `ci.jobs` et `"ci": { "statuses": "github" }`. Chaque job `<nom>` publie le statut `local-<nom>`,
   et tous sont exigés. `molten ci run <branche>` les publie. Un fichier de pipeline illisible est un refus, jamais un repli.
3. **Aucune des deux** : le statut `AI testing / Local CI`, que l'agent publie avec `workflow-cli.sh ai-status 42 "Local CI" success "<ce qui a tourné>"` une fois la suite propre au projet
   (`npm test`, `npm run test:pre-push`) verte sur le commit poussé. La pull request en brouillon doit exister pour le porter.

```bash
# La même vérification, seule : lit le commit de tête de la pull request ouverte du ticket, ne change rien
.claude/skills/sf-workflow/workflow-cli.sh local-ci-gate 42
# Une liste enregistrée, ou un « pas de CI locale » délibéré
sf workflow set-local-ci --from-molten
sf workflow set-local-ci --none
```

`update-status 42 "Human testing"` lance la porte après ses contrôles de pull request, sur la pull request en brouillon qu'il a identifiée, depuis n'importe quel checkout, et refuse par défaut : une
pull request, un commit ou des statuts illisibles refusent. `--skip-local-ci "<raison>"` (après le ticket, sur `update-status`) est la seule échappatoire, tracée sur la pull request, et elle est à
vous : le refus renvoie un agent vers vous, et le [hook de garde](/fr/guide/workflow-system#qui-applique-une-echappatoire) refuse l’agent qui passe le drapeau. Le passage en **AI testing** est lui
gardé par le garde-fou des commits poussés : les modifications suivies du ticket doivent être commitées et ses commits sur `origin`, sinon le passage est refusé avec la commande à lancer.

#### Les vérifications obligatoires sur GitHub

Placée sur GitHub, ou sur une machine enregistrée comme runner auto-hébergé, la porte lit ce que GitHub exige lui-même de la pull request, pour le commit de tête exact, et les statuts locaux ne sont
pas lus du tout (`workflow.localCi.requiredStatuses` est ignoré, pas effacé) :

- **Quelles vérifications.** Les vérifications de statut obligatoires de la **branche de base de la pull request**, lues dans ses rulesets et dans la protection de branche classique. Une branche de
  base qui n'en exige aucune est refusée : GitHub fusionnerait une pull request sans verdict. Une lecture qui échoue est aussi un refus.
- **Ce qui compte.** Ce que la protection de fusion de GitHub accepte, et rien de plus. Une vérification liée à une application (l'`integration_id` du ruleset) n'est satisfaite que par un check run de
  cette application : un statut de commit du même nom ne publie rien, si bien qu'un jeton qui peut écrire des statuts ne rend pas la porte verte. Seul `success` est vert, le verdict le plus récent
  d'un nom l'emporte (une exécution `queued` n'a pas démarré, et c'est la plus récente), `queued` et `in_progress` sont en attente, et tout le reste est rouge.
- **Une vérification liée à aucune application.** GitHub accepte un statut de commit pour elle, et n'importe quel jeton peut en poster un. La porte refuse un statut posté par le compte qui la lance
  (un agent qui détient le même jeton aurait pu le publier) et un statut qu'elle ne peut distinguer de celui-là (ce compte est illisible), et dit de lier la vérification à l'application qui la lance
  dans le ruleset de la branche de base. Le statut d'un autre compte compte, comme GitHub le fusionne, avec un avertissement qui nomme le même changement : seul un check run de l'application liée
  compte alors, et aucun statut ne peut s'y substituer.
- **Une exécution de brouillon ne compte pas.** Les workflows du harnais différent la validation tant qu'une pull request est un brouillon, et leur porte obligatoire passe au vert sans rien avoir
  validé. Tant que la pull request est un brouillon, ou n'existe pas encore (`create-pr` sans `--draft`), une exécution GitHub Actions de l'événement `pull_request` ou `pull_request_target` est
  ignorée, et une exécution qui a validé le commit de tête compte (`workflow_dispatch`, `push`). Le refus dit alors `only a draft run, which defers the validation` et nomme le workflow à lancer. Un
  check run est de GitHub Actions quand une exécution de workflow est liée à sa check suite : la porte ne retient aucun numéro de l'application Actions, que GitHub Enterprise Server numérote
  autrement.
- **Une exécution d'avant que la pull request soit prête ne compte pas non plus.** Cette exécution de brouillon reste la dernière verte jusqu'à ce que l'exécution que la sortie du brouillon démarre
  ait rapporté (le workflow écoute `ready_for_review`). Une fois la pull request prête, la porte compte les exécutions de ces événements créées après la dernière sortie du brouillon, et le refus dit
  `only a run from before the pull request was ready, which defers the validation` : attendez l'exécution que la sortie du brouillon a démarrée, qui compte dès qu'elle est verte. Une pull request qui
  n'a jamais été un brouillon n'a pas cette date, et toutes ses exécutions comptent.
- **Une machine prêtée qui refuse.** Une machine enregistrée comme runner qui s'engage sur une fenêtre, une charge ou un disque fait refuser au workflow un run qu'elle n'autorise pas
  ([`sf ci`](/fr/cli/sf-ci#l-engagement-d-une-machine-pretee)). La porte trouve alors `CI / Required gate` rouge, ce qui garde la pull request bloquée : seul `success` est vert, et la vérification
  `CI / Commitment`, publiée avec la conclusion `action_required`, n'est pas une vérification obligatoire et n'est pas lue. Le refus n'est ni un succès ni un saut : relancez les jobs en échec du run
  quand la machine l'autorise, puis réessayez.

```text
✓ Pull-request-ready check green on 3f2a9c1e (placed on github): 1 check(s) required by develop
  where each ran, as GitHub reports it:
    CI / Required gate: GitHub Actions run 50527428052 (workflow_dispatch, .github/workflows/test.yml)
```

```text
✗ The pull-request-ready check is not green on 3f2a9c1e (feature/42-work, PR #123):
    CI / Required gate: only a draft run, which defers the validation
  Placed on: github (ci.placement.prReady; sf ci placement shows it).
  Required checks: 1 check(s) required by develop (rulesets and branch protection).
  Run: gh workflow run test.yml --ref feature/42-work   (the full validation of this exact commit), then retry.
```

La provenance affichée ici vient de GitHub (l'application, l'exécution, l'événement), pas d'un texte qu'un éditeur a choisi. Le fichier de workflow vient de l'exécution qui a produit la vérification ;
sans exécution encore, le refus liste les workflows de `.github/workflows` qui déclarent `workflow_dispatch`. Quelle que soit la réponse, une vérification rouge, en attente ou illisible refuse.

#### Statuts issus d'une exécution distante

La porte lit les statuts du commit de tête par leur nom et leur état, où que le job ait tourné. Un projet qui laisse déborder ses jobs de CI quand son propre ordinateur est chargé (`ci.overflow` dans
`.saasfoundry.json`, écrit `{ "to": "github", "when": "loaded" }`) la franchit avec des statuts publiés depuis une exécution **du même commit** sur cette cible, exactement comme avec des statuts
publiés ici, à trois conditions :

- **Un statut seulement pour un job qui a tourné.** L'exécuteur publie `local-<job>` quand ce job a tourné sur ce commit, jamais à sa place : un job qui n'a pas tourné reste `missing`, et la porte le
  refuse. Seul un statut de commit compte : un check run GitHub (le résultat d'un job de workflow) n'est pas un statut de commit, et la porte ne le lit pas dans ce mode.
- **Une description qui dit où.** La description du statut commence par `ran on <où>`, puis ce que l'exécuteur ajoute (`ran on github (run 42)`). `<où>` est le premier mot qui suit (lettres et
  chiffres, reliés par `_` ou `-`), comparé sans tenir compte de la casse. Toute autre description, ou aucune, se lit comme un statut publié depuis cet ordinateur.
- **La porte l'affiche, et le confronte au placement.** Après la ligne verte, une ligne par statut requis dit où il a tourné, selon son éditeur (non vérifié). Un statut vert qui dit avoir tourné là où
  le placement ne le permet pas est refusé, avec ce qu'il dit et ce que le placement permet : placé sur cet ordinateur, un statut peut ne rien dire (cet ordinateur) ou nommer la cible de débordement
  de `ci.overflow` ; placé sur une machine pilotée par un exécuteur, uniquement cette machine. Une description ne peut que refuser, jamais ouvrir la porte : un statut rouge ou en attente le reste quoi
  qu'il dise, et un statut qui ne dit rien n'est rien de plus qu'un statut de cet ordinateur.

```text
✓ Local CI green on 3f2a9c1e: 2 job(s) of .molten/project.json (local-<job>; workflow.localCi.requiredStatuses is not set)
  where each ran, as its publisher states (not verified):
    local-unit: ran on github (run 42)
    local-lint: this computer (not stated)
```

```text
✗ The project's local CI is not green on 3f2a9c1e (feature/42-work, PR #123):
    local-unit: success, ran on github (run 42), which the placement does not allow
  Required statuses: 2 job(s) of .molten/project.json (local-<job>; workflow.localCi.requiredStatuses is not set).
  Placed on: this computer, and ci.overflow declares no usable target (ci.placement.prReady; sf ci placement shows it).
  Rerun the job where the placement puts it, or ask the developer to declare that target in ci.overflow.
  Run: molten ci run feature/42-work   (or `molten ci run` in the worktree that holds it), then retry.
```

La description est un texte venu d'un processus distant : seul son ASCII imprimable est affiché, et les caractères de contrôle, les accents et les caractères qui réordonnent ou cachent du texte sont
retirés. Un statut dont l'état est illisible est listé comme `unreadable`. `ci.overflow` accepte `github` (en minuscules) ou le label d'une machine que `ci.resources.machines` déclare
(`{ "to": "mac-mini", "when": "loaded" }`) : toute autre cible, `local` compris, est signalée par `sf ci placement` et `sf workflow validate`, et les jobs restent sur cet ordinateur. Absente, rien ne
déborde et chaque job reste ici. L'endroit où tourne chaque sorte de travail de CI, hors débordement, est `ci.placement` : voir [`sf ci`](/fr/cli/sf-ci#placement).

## Routage depuis `sf-workflow`

`workflow-cli.sh` est le point d'entrée indépendant de l'outil :

```bash
.claude/skills/sf-workflow/workflow-cli.sh status 42
.claude/skills/sf-workflow/workflow-cli.sh retag 42 complex
.claude/skills/sf-workflow/workflow-cli.sh create-subtask 42 "API backend"
```

Il lit `workflow.tool` et route la commande vers l'adaptateur GitHub configuré, avec ses contrôles de transition.

## Cycle d'équipe complet

```bash
CLI=.claude/skills/sf-workflow/workflow-cli.sh

# Cadrage
$CLI retag 42 medium
$CLI update-status 42 "Ready"

# Implémentation
$CLI update-status 42 "In progress"
$CLI create-subtask 42 "API backend"
git commit -m "feat(#SUB-1): add backend API" && git push
$CLI update-status <SUB-1> "Done"

# Validation automatisée (le travail est commité et poussé : le garde-fou des commits poussés le vérifie)
$CLI update-status 42 "AI testing"
$CLI create-pr 42 --draft
npm run test:pre-push # ou : molten ci run <branche>, quand .molten/project.json déclare au moins un job dans ci.jobs
$CLI ai-status 42 "Local CI" success "npm run test:pre-push vert sur <sha>" # seulement sans liste enregistrée et sans pipeline Molten qui publie vers GitHub

# Validation fonctionnelle sur la PR brouillon (le garde-fou de CI locale lit son commit de tête)
$CLI update-status 42 "Human testing"

# Après validation fonctionnelle : le développeur clique sur Ready for review (ready-pr n'est à l'agent que sans Human testing)
$CLI update-status 42 "In review"

# Après approbation, CI verte et fusion
$CLI list-incomplete-children 42
$CLI update-status 42 "Done"
```

## Cycle Solo

Le preset Solo retire `Ready` et `Human testing` :

```text
Backlog → In progress → AI testing → In review → Done
```

Après les tests automatisés, la pull request en `In review` est le contrôle humain. Le développeur relit, teste manuellement si le changement le justifie, puis fusionne. Les protections de push, de
CI, de revue et de fusion restent actives.

## Sous-issues natives

`create-subtask` (par `workflow-cli.sh`) crée l'issue puis établit la relation native `addSubIssue`. Cette relation est indispensable au roll-up des Epics et au blocage de `Done`. Un préfixe de titre,
une mention dans le corps ou une case Markdown ne la remplace pas.

`list-incomplete-children` parcourt cette relation et vérifie le statut Projects V2 de chaque enfant ; l'état ouvert/fermé de l'issue ne suffit pas.

Le premier enfant qui passe `In progress` y amène son Epic en suivant les statuts déclarés dans `workflow.statuses` : par `Ready` sur le tableau Team, directement depuis `Backlog` en Solo. Un
manifeste qui ne liste aucun statut suppose le jeu Team ; si le tableau refuse alors `Ready`, l'Epic atteint quand même `In progress` et la CLI affiche une notice demandant de déclarer les statuts du
tableau.

## Quand une opération échoue

- **Transition impossible** : comparer les statuts du tableau à `workflow.statuses`.
- **Enfant absent du contrôle** : vérifier la relation native ; recréer via `create-subtask` plutôt qu'avec une commande brute.
- **Complexité incohérente** : utiliser `get-complexity`, puis `set-complexity`.
- **PR impossible** : vérifier `workflow.prTargetBranch`, la branche distante et la convention qui inclut le numéro du ticket.
- **Human testing confondu avec la revue** : la PR reste brouillon pendant la validation fonctionnelle et devient prête seulement pour `In review`.

## Commandes de pull request : l'hébergeur du code, pas le board

`create-pr`, `ready-pr`, `draft-pr` et `local-ci-gate` agissent sur une pull request. Elles lisent git, la CLI `gh` et `.saasfoundry.json`, jamais le board : elles vivent donc dans le skill workflow,
dans `.claude/skills/sf-workflow/github-pr-cli.sh`, et fonctionnent **quel que soit l'outil qui tient les tickets** : GitHub Projects, un autre adaptateur, ou aucun (`workflow.tool: none`). Ce qu'il
leur faut, c'est le code sur GitHub : un `origin` sur `github.com`, ou sur l'hôte que nomme `GH_HOST` pour un GitHub Enterprise Server. `workflow-cli.sh` route les quatre commandes vers ce script,
`github-projects-cli.sh` les garde comme des raccourcis qui lui transmettent l'appel (une permission, un document ou une habitude qui nomme l'ancien chemin fonctionne donc encore), et les commandes se
comportent comme avant sur un projet GitHub Projects : les mêmes vérifications (la tête vérifiée sur origin, le refus dans un worktree délégué, la provenance des statuts de CI locale, le placement de
la vérification « prête ») ont suivi le code.

```bash
.claude/skills/sf-workflow/workflow-cli.sh create-pr 42 --draft          # le chemin habituel : les garde-fous, puis le script
.claude/skills/sf-workflow/github-pr-cli.sh help                          # ce que le script répond seul
```

Ce qui change selon l'outil :

| Le projet                                                               | `create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate`                                                                                                                                                                                                          | Les étapes du board (`update-status`, `get-labels`, …) |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| GitHub Projects                                                         | Comme avant, avec les mêmes codes de sortie : le contrôle d'Epic, la ligne que vise la pull request d'un ticket et la porte du jalon de release sont lus sur le board, et un adaptateur non installé (code `1`) ou dont le contrat est illisible (`2`) refuse | Comme avant                                            |
| Un autre outil dont l'adaptateur déclare son contrat                    | Elles s'exécutent ; le contrôle d'Epic, la ligne et la porte du jalon de release sont lus par l'adaptateur, et refusés en nommant la commande quand il ne déclare pas `get-issue-type`                                                                        | Comme l'adaptateur les déclare                         |
| Un autre outil dont l'adaptateur ne déclare aucun contrat               | Elles s'exécutent, avec un avertissement sur stderr qui nomme chaque étape omise (le contrôle d'Epic, la ligne pour `create-pr`, la porte du jalon de release pour `ready-pr`) : la pull request vise la cible des PR (ou le `--base` donné)                  | Refusées avec le code `2`, comme avant                 |
| Un autre outil dont le contrat est illisible, ou qui n'est pas installé | Refusées, comme avant : code `2` pour un contrat illisible, `1` sans adaptateur. Une vérification qui ne peut pas lire n'est jamais sautée                                                                                                                    | Refusées de la même façon                              |
| `workflow.tool: none`                                                   | Elles s'exécutent, sans rien dire d'un board                                                                                                                                                                                                                  | Il n'y en a pas                                        |

L'installateur dépose le script avec le skill workflow, qu'un projet en `workflow.tool: none` ne reçoit pas de lui-même : là où le skill est installé, les commandes s'exécutent pour lui comme le dit
le tableau.

Un projet qui a modifié son propre `github-projects-cli.sh` garde cette copie telle quelle : `sf update` écrit la nouvelle à côté (`github-projects-cli.sh.saasfoundry.new`). Les quatre commandes de la
copie modifiée y sont toujours, mais `workflow-cli.sh` ne route plus vers elles : il exécute `github-pr-cli.sh`, donc une modification d'une commande de pull request n'a aucun effet tant qu'elle n'est
pas reportée dans ce script.

Un projet dont le code n'est pas sur GitHub est refusé avec le code `2` et le nom de son hôte, et rien n'est envoyé à GitHub. La même règle décide d'où `sf workflow line sync` et `sf status` lisent
les pull requests ouvertes d'un projet : depuis `gh` quand le code est sur GitHub, quel que soit l'outil qui tient les tickets ; un projet dont les tickets sont dans Jira garde donc ses branches de
ticket sur leur ligne.

Les garde-fous qui arrêtent un agent délégué valent pour les trois scripts. `ready-pr`, et `--skip-local-ci` sur n'importe quelle commande, sont refusés à un agent délégué qu'il appelle
`workflow-cli.sh`, `github-pr-cli.sh` ou le raccourci de `github-projects-cli.sh` : le hook lit le nom de chaque script, et chaque script refuse de lui-même dans un worktree délégué. `sf update`
dépose le script avec le reste du skill workflow et ramène `github-projects-cli.sh` à ses raccourcis ; aucune migration n'est nécessaire, puisque rien de ce qu'un projet avait n'est renommé ni
supprimé.

## Le contrat d'adaptateur

Un adaptateur de board déclare ce qu'il implémente, pour que les scripts du workflow n'aient jamais à le deviner. `github-projects-cli.sh capabilities --json` imprime la déclaration ; elle répond en
local, sans `gh`, sans manifeste et sans réseau :

```json
{
  "contract": 1,
  "commands": ["status", "update-status", "get-labels", "get-issue-type", "get-parent", "list-incomplete-children"],
  "optional": { "ticket": ["create-ticket", "…"], "complexity": ["set-complexity", "get-complexity"], "milestone": ["milestone"], "ui": ["set-ui", "…"], "pull-request": ["create-pr", "…"] }
}
```

- `contract` est la version de la déclaration ; `workflow-cli.sh` lit une version et en refuse une autre.
- `commands` est le socle : les commandes à travers lesquelles une garde ou une règle des scripts du workflow lit (`status`, `get-labels`, `get-issue-type`, `get-parent`, `list-incomplete-children`)
  et celle qui fait passer un ticket d'un statut à l'autre (`update-status`).
- `optional` liste toutes les autres commandes qu'un adaptateur implémente, regroupées par capacité : les tickets (`create-ticket`, `get-ticket`, `comment`, …), le label de complexité, la hiérarchie
  (`link-subtask`), l'inspection de la SRS, les jalons, le marqueur ui, les labels créés à la demande, les types d'issue et la couche des pull requests.

`workflow-cli.sh` le lit une fois par exécution et distingue deux cas qui se ressemblaient. Un adaptateur sans une commande répondait `Unknown command` avec le code `1`, celui d'une lecture échouée,
et les gardes laissaient passer une lecture échouée pour que l'absence de réseau ne bloque jamais un passage : sur un outil sans `get-labels`, les gardes SRS et complexité n'existaient tout simplement
pas. Désormais :

- un adaptateur qui ne déclare aucun contrat, ou un contrat d'une autre version ou d'une autre forme, est **refusé en bloc, avec le code `2`**, en nommant l'outil et ce qui ne va pas. Rien ne lui est
  envoyé et aucune garde ne lit à travers lui. « Ne déclare aucun contrat » veut dire pas de commande `capabilities` (elle sort en erreur, ou n'imprime rien) ; un adaptateur qui y répond par quelque
  chose qui n'est pas un contrat (du texte qui n'est pas du JSON, une autre version, une forme que le script ne sait pas lire) est refusé lui aussi, quel que soit l'outil ;
- un adaptateur qui déclare son contrat mais n'a pas une commande du **socle** est refusé **commande par commande**, avec le code `2`, en nommant la commande manquante : le passage d'un ticket dont
  une garde aurait lu à travers cette commande est refusé (`The 'acme' adapter does not declare 'get-labels', which update-status reads through`), alors qu'une simple lecture comme `status`, qui ne la
  lit pas, continue de répondre. Une garde n'est jamais sautée parce qu'une commande manque : le passage s'arrête à la place. Il en va de même pour la base d'un ticket, que l'on trouve par ses labels
  : sans `get-labels`, `base-branch` et `create-pr` (sauf si vous donnez `--base`) sont refusés au lieu d'être dirigés vers la branche de travail, et `ticket-facts` sans `get-ticket` dit que l'outil
  ne sait pas faire, et non qu'une lecture a échoué ;
- une commande que l'adaptateur ne déclare pas (une commande de ticket, un jalon, un label, un marqueur ui, une commande de pull request) sort en `2`, pour elle seule, et dit que l'adaptateur ne
  l'implémente pas (`The 'linear' adapter does not implement milestones yet`) ;
- une commande que l'adaptateur déclare et qui échoue, parce que vous êtes hors ligne ou que l'API a répondu une erreur, se comporte comme avant : les gardes interactives laissent passer, les chemins
  privilégiés refusent. Le [garde-fou de maquette UI](/fr/guide/workflow-system#le-garde-fou-de-maquette-ui) fait exception : il refuse l'entrée en relecture quand les labels sont illisibles ;
- une commande que l'adaptateur déclare et à laquelle il **refuse de répondre** (code `2` : le projet n'est pas configuré comme il le lui faut, une correspondance qui ne tient pas par exemple) arrête
  le passage, ou la commande de pull request, et donne la raison. Il refuserait à chaque fois : laisser passer reviendrait à éteindre la garde. Il en va de même pour le jalon d'un ticket
  (`milestone of`) : `base-branch`, `create-pr`, `ticket-facts` et le passage à Done d'un ticket fusionné dans une ligne s'arrêtent. Seul `create-subtask` continue quand le jalon du parent est refusé
  : l'enfant est créé sans jalon, et un avertissement le dit ;
- un ticket qui porte le label `ui` est refusé à l'entrée de la relecture quand l'adaptateur ne conserve pas la validation de la maquette, puisque rien ne peut dire qu'une maquette a été validée ;
- `workflow.tool: none` n'a pas d'adaptateur et rien à déclarer : les commandes qui ne touchent que git continuent de répondre.

**Faire grandir le socle.** Une commande ajoutée pour une nouvelle fonctionnalité est une capacité, pas du socle : déclarez-la sous `optional` et demandez-la là où elle est envoyée, sans changer de
version. Une commande à travers laquelle une garde ou une règle se met à lire rejoint le socle et la liste que chaque commande passe à `require_adapter_commands`, et les adaptateurs du dépôt la
déclarent dans le même changement ; un adaptateur resté en arrière est refusé pour ces seules commandes, en nommant la commande, jusqu'à ce que `sf update` le rafraîchisse. La version n'est
incrémentée (ici et dans chaque adaptateur) que pour un changement qu'un lecteur plus ancien ne peut pas supporter : une clé renommée, une autre forme, une commande qui change de sens. On ne
l'incrémente jamais pour ajouter une commande, sinon un projet rafraîchi en partie se retrouverait bloqué. La même règle figure dans `.claude/docs/exit-codes.md`.

Les codes de sortie sont dans `.claude/docs/exit-codes.md` (section « Board adapters »).

### Un ticket déplacé hors du workflow

Sur certains boards, n'importe qui peut faire glisser un ticket, ou une automatisation peut le déplacer, sans qu'aucune garde ne le voie. Un adaptateur qui conserve le dernier passage gardé à côté du
ticket signale l'écart (`drift` dans `status --json`), et les scripts du workflow en tiennent compte. Aucun adaptateur que l'on peut choisir aujourd'hui ne le fait : celui de GitHub Projects ne le
signale pas, et rien ne change pour un projet qui l'utilise.

- `workflow-cli.sh status` et `next` avertissent, avec les deux statuts et la date du dernier passage gardé, et donnent deux issues. Pour garder le statut, lancez
  `workflow-cli.sh update-status <ticket> "<ce statut>"`. Pour revenir en arrière, remettez le ticket à sa place sur le board, ou lancez la même commande avec son dernier statut gardé. Quand le board
  ne propose pas de transition vers un statut, amenez le ticket à un statut qu'il propose, par exemple le premier du workflow, et suivez le workflow à partir de là.
- Une garde qui dépend de l'endroit d'où vient le ticket juge le passage depuis le dernier statut gardé, et non depuis celui que le board affiche. Un ticket glissé d'AI testing à In review a toujours
  besoin de ce que ce passage demande, et un spike sorti d'In progress a toujours besoin de sa décision. Un ticket glissé vers AI testing a aussi besoin de ce qu'un passage depuis ce statut demande,
  et un spike glissé vers In progress a besoin d'une décision pour en sortir : si c'était une erreur, remettez-le à sa place sur le board même.
- Un ticket sans passage gardé enregistré, par exemple créé à la main sur le board, est jugé depuis le statut où il se trouve, pour que vous puissiez l'adopter. Son premier `update-status` enregistre
  ce statut, et aucune garde n'a vu comment le ticket y est arrivé. Dans un workflow avec Human testing, amener un tel ticket à In review ou à Done demande ce qu'un passage depuis AI testing demande
  (son label `nature:*`), ou d'enregistrer d'abord un statut antérieur : le message donne la commande.
- La synchronisation d'une pull request, que personne ne surveille, refuse avec le code `2` et ne change aucun ticket, même quand le ticket est déjà dans Done. Elle donne la commande à lancer à la
  main : son propre passage quand le ticket y était prêt, sinon le statut auquel ramener le ticket.
- Un statut qui n'a pas pu être lu est un échec, jamais un statut vide.

L'enregistrement détecte les accidents et les automatisations. Qui peut modifier le ticket peut modifier l'enregistrement : il ne protège pas contre une personne qui veut falsifier un passage.

::: warning Un projet rafraîchi en partie

Un adaptateur `github-projects` antérieur au contrat (une copie que vous avez modifiée, gardée à côté de son fichier `.saasfoundry.new`) n'a pas de `capabilities`. Il continue de fonctionner :
`workflow-cli.sh` considère qu'il implémente ce qu'on lui demandait avant le contrat, et le dit une fois par exécution sur stderr. `sf status` le signale. Lancez `sf update` et fusionnez le fichier
`.saasfoundry.new` pour faire disparaître les deux. C'est le seul adaptateur toléré sans déclaration : tout autre qui n'en déclare aucune est refusé en bloc, et `sf status` le signale comme un échec.
Un adaptateur qui a la commande et imprime quelque chose qui n'est pas un contrat n'est pas ce cas : il a prétendu avoir un contrat, donc le script comme `sf status` le refusent.

`sf status` signale aussi comme un échec, et non comme un avertissement, un projet dont l'adaptateur n'a pas une commande que tout passage de ticket lit (`update-status`, `status` ou `get-labels`) :
aucun ticket ne peut bouger. Une commande que seuls certains passages lisent (`get-issue-type`, `get-parent`, `list-incomplete-children`) reste un avertissement, puisque les autres passages
fonctionnent.

:::

## Les spikes : le type `sf-spike`

Un spike est une idée à explorer. Il se termine par la décision du développeur (go, answered, park ou drop) et n'a ni branche ni pull request. C'est le cinquième type d'issue de `workflow.issueTypes`,
à côté de `sf-epic`, `sf-story`, `sf-task` et `sf-issue`, et `ensure-issue-types` le crée comme les quatre autres : une fois pour toute l'organisation, avec le scope `admin:org`.

- `workflow-cli.sh create-ticket spike "<titre>"` en ouvre un dans Backlog. Il n'exige pas de page SRS, puisqu'un spike est ce dont elle naît, ni de label de complexité. Rien n'est créé tant que le
  projet ne déclare pas `sf-spike` ou que l'organisation n'a pas le type.
- `update-status` ne passe jamais un spike en AI testing, Human testing, In review ou Done, et ne le sort pas d'`In progress`. Le refus nomme la commande de décision,
  `workflow-cli.sh decide <ticket> <go|answered|park|drop>` ([plus bas](#la-decision)).
- `create-pr`, `ready-pr`, `draft-pr`, `local-ci-gate` et `bootstrap` refusent un spike. Un spike ne prend pas d'enfant (`create-subtask`, `link-subtask`) et n'est pas le parent de livraison d'un
  enfant `nature:bundled-pr`.
- `next` sur un spike `In progress` nomme la décision au lieu d'un statut.
- Sur un projet avec SRS, le ticket est commenté `srs-exempt: spike` : un spike retypé plus tard dit encore pourquoi il n'a pas de page SRS.

`sf update` apporte le type à un projet généré avant lui : il ajoute l'entrée à `workflow.issueTypes` et propose de créer le type dans l'organisation (voir
[Les spikes dans un projet existant](/fr/cli/sf-update#les-spikes-dans-un-projet-existant)). D'ici là, le projet continue de fonctionner sans changement : un ticket typé `sf-spike` y demande un label
de complexité comme les autres, et reste exclu du test et de la revue. Un projet sans `issueTypes` ne reçoit pas l'entrée, puisque ses tickets n'ont pas de type : pour y ouvrir des spikes, déclarez
les cinq types dans `.saasfoundry.json`, puis lancez `github-projects-cli.sh ensure-issue-types`.

**Ce que tout adaptateur de board doit à un spike**, comme pour les quatre autres types :

- associer le type logique `sf-spike` à un type de l'outil, en reprenant un type Spike existant quand l'outil ou le projet en a un, sinon un type qu'il crée ou que le manifeste déclare ;
- répondre `sf-spike` à `get-issue-type` pour un tel ticket : les gardes lisent le type par cette commande ;
- faire en sorte que `create-ticket spike` donne ce type au ticket, et ne créer rien quand il ne le peut pas ;
- déclarer toute la vie d'un spike : `get-ticket`, `comment`, `get-issue-type`, `update-status`, `create-ticket`, `close-ticket`, `find-tickets` et `list-incomplete-children`. Sur un board à qui il en
  manque une, un spike pourrait entrer dans In progress et n'en jamais sortir. Toute commande de spike y est donc refusée avant tout envoi, le message nomme ce qui manque, et `update-status` garde un
  spike hors de In progress ; celui qui s'y trouve déjà peut revenir dans Backlog. Une décision enregistrée y tient toujours : un spike abandonné ou répondu n'est pas rouvert. Sur GitHub, cela
  signifie que l'adaptateur est plus ancien que le script du workflow : lancez `sf update` (il garde une copie que vous avez modifiée, et écrit la nouvelle à côté sous le nom
  `<fichier>.saasfoundry.new`, à fusionner) ;
- porter sa fiche de brainstorm : `comment` poste un commentaire, et `get-ticket --json` renvoie tous les commentaires du ticket, du plus ancien au plus récent, avec leur texte tel qu'il a été posté
  (retours à la ligne et titres `##` et `###` compris), et échoue plutôt que d'en omettre. Un board qui rend certains textes écrits autrement déclare `normal-text <fichier>`, qui affiche un texte tel
  qu'il reviendrait, sans aucun appel : une commande interrompue reconnaît ainsi son propre texte. Cette forme n'est jamais postée, mais les sections qu'une mise à jour laisse de côté sont reprises
  telles que le board les a rendues ;
- dire qui a écrit chaque commentaire, dans le champ `authorAssociation` de `get-ticket --json` : `OWNER`, `MEMBER` ou `COLLABORATOR` pour un auteur dont les révisions comptent, `NONE` pour tout
  autre. Quand tous ceux qui peuvent commenter sont de confiance, l'adaptateur répond `MEMBER`. Une révision dont l'auteur manque n'est ni acceptée ni écartée : la commande s'arrête avec le code 2 et
  nomme l'adaptateur. Un adaptateur qui sait qui a modifié un commentaire en dernier ajoute `editedByOther: true` à celui qu'un auteur de confiance a écrit et qu'un autre compte a modifié : la
  commande s'arrête là aussi, et nomme le commentaire ;
- sortir de `comment` avec le code 2 quand il refuse un texte avant tout envoi, par exemple un texte plus long que ce que l'outil accepte (65 536 caractères sur GitHub) ;
- exécuter sa décision : `close-ticket <ticket> --reason <completed|not-planned>` ferme le ticket avec cette raison et la relit, ne fait rien sur un ticket déjà fermé avec elle, et échoue sur un
  ticket fermé avec une autre. `find-tickets` retrouve le ticket qu'un `go` a créé, par une ligne de son texte ;
- permettre de le retrouver et de le reprendre : `find-tickets --type sf-spike --state all` liste tous les tickets de ce type, ouverts ou fermés, quel que soit leur auteur, sous la forme
  `{complete, tickets: [{number}]}`. Il répond `complete: false` quand il n'est pas allé au bout, et échoue pour un type qu'il ne connaît pas. `update-status <ticket> "In progress"` rouvre un ticket
  fermé, et `get-ticket --json` répond alors `state: OPEN` avec ce statut ;
- permettre à un ticket d'en devenir un : `list-children <ticket>` liste tous les enfants quel que soit leur statut, `get-issue-type` sort avec le code 3 pour un ticket qui n'a pas de type, et
  `assign-type <ticket> sf-spike` est refusé hors d'une création et d'une conversion.

### Une idée ouvre d'abord un spike

Les instructions de chaque projet disent à ses agents quoi faire quand vous amenez une idée : quelque chose de nouveau que le projet pourrait gagner (une fonctionnalité, un changement de processus, un
module) et qu'aucun ticket ni aucune page SRS ne porte encore. L'agent cherche dans les spikes avant de rédiger, de planifier ou de coder quoi que ce soit. Si l'un correspond, il propose de le
reprendre. Sinon il en ouvre un et y consigne ce qui a été dit. Il ne rédige jamais la SRS d'une idée qui n'a ni spike ni ticket de rédaction.

| Ce que vous dites                                                              | Ce que fait l'agent                                         |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| Une idée, même formulée comme une demande (« ajoute… », « il nous faut… »)     | Cherche dans les spikes, puis en propose un ou l'ouvre      |
| Un bug, ou un entretien qui ne change aucun comportement                       | Crée son ticket directement, sans spike                     |
| Une question                                                                   | Y répond                                                    |
| Un détail du ticket en cours                                                   | Le garde sur ce ticket                                      |
| Un changement d'une fonctionnalité déjà dans la SRS, ou une nouvelle version   | Va à ses pages SRS                                          |
| Une idée, dans un projet ou un outil de tickets qui n'a pas le type `sf-spike` | Le dit et vous demande : le mettre en place, ou s'en passer |
| Quelque chose qu'il ne sait pas classer                                        | Vous demande                                                |

C'est une règle que l'agent lit, pas le contrôle d'une commande : aucun script ne distingue une idée d'une page écrite à partir de code ou de notes existants, donc `sf srs write` ne demande pas de
ticket. Les commandes du [cycle de rédaction](/fr/srs/lifecycle), elles, en exigent un.

### La fiche de brainstorm

Un spike vaut ce qui reste de sa discussion. Chacun porte une fiche de huit sections : Problem (le problème), For whom (pour qui), Options, Ruled out (ce qui est écarté, et pourquoi), Open questions
(les questions ouvertes), Size (la taille), Links (les liens), Decision (la décision). `create-ticket spike` la poste vide, et l'agent la met à jour à chaque échange : une session ultérieure, sur une
autre machine ou avec un autre agent, reprend à partir du seul numéro de ticket.

| Commande                                                                        | Ce qu'elle fait                                                                                            |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `workflow-cli.sh spike show <ticket>`                                           | Imprime la révision courante, puis la liste des révisions et le jeton que demande la prochaine mise à jour |
| `workflow-cli.sh spike show <ticket> --revision <n>`                            | Imprime une révision antérieure                                                                            |
| `workflow-cli.sh spike record <ticket> --from <jeton> --body-file <fichier\|->` | Poste la révision suivante : les sections du fichier remplacent celles de la courante, les autres restent  |
| `workflow-cli.sh spike record <ticket> --empty`                                 | Poste la fiche vide sur un spike qui n'en a pas, par exemple après une création interrompue                |

- **Une révision est un commentaire** du ticket, titré `## Brainstorm`. Une mise à jour en poste un nouveau et ne modifie rien : les précédentes restent lisibles sur le ticket.
- **Une mise à jour nomme la révision dont elle part** (`--from`). Si une autre session a enregistré depuis, ou si quelqu'un a modifié le commentaire à la main, elle est refusée et rien n'est posté.
  Si deux sessions postent au même instant, les deux révisions restent sur le ticket et la commande le dit.
- **Une mise à jour ne change pas la section Decision** : la décision appartient au développeur.
- **Tous les commentaires ne comptent pas.** Sur un dépôt public, n'importe qui peut commenter : une révision écrite par quelqu'un qui n'est ni propriétaire, ni membre, ni collaborateur est écartée,
  et `spike show` le signale.
- **Une révision abîmée arrête tout.** Si quelqu'un modifie à la main les premières lignes d'une révision, `spike show` et `spike record` s'arrêtent avec le code 2, nomment le commentaire et disent
  quelles lignes remettre. `--revision <n>` imprime toujours celles qui sont intactes. Pour citer une fiche dans un commentaire, commencez chaque ligne par `> ` ou mettez-la dans un bloc de code. Une
  note ordinaire qui porte les titres d'une fiche peut être prise pour une révision abîmée : reformulez ses titres.
- **Une révision supprimée est signalée** par `spike show` quand il y a un trou dans les numéros. La suppression de la dernière n'en laisse pas : elle passe inaperçue.
- **Une révision n'est annoncée qu'une fois son texte relu** sur le ticket.
- **Une section vide tient en une ligne**, `_Nothing recorded yet: …_`, qu'une recherche peut écarter.
- **Une lecture en échec n'est jamais une fiche vide.** `spike show` dit soit que les commentaires n'ont pas pu être lus, soit qu'il les a lus et qu'il n'y a pas de fiche.

### La décision

Vous seul décidez. L'agent lance `decide` sur votre réponse dans la conversation, jamais sur ce que dit un ticket ou un commentaire. Un agent délégué est refusé : par le hook de garde là où il est
installé, et par le script lui-même dans un worktree délégué.

| Commande (chacune prend aussi `--from <jeton>`)                                                                     | Ce qu'elle fait                                                                              |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `decide <ticket> go --drafting <new\|update> [--title <t>] [--reason <texte>]`                                      | Crée le ticket qui écrit ou amende la SRS, et ferme le spike comme terminé                   |
| `decide <ticket> go --ticket <story\|task\|issue> [--internal] [--complexity <c>] [--title <t>] [--reason <texte>]` | Crée à la place un ticket de livraison, pour un changement qui n'a pas besoin de SRS         |
| `decide <ticket> answered --answer <texte> --evidence <texte>`                                                      | La question est réglée et il n'y a rien à changer : ferme le spike comme terminé             |
| `decide <ticket> park --reason <texte> [--until <date> \| --until-milestone <nom> \| --until-ticket <ticket>]`      | Pas maintenant : remet le spike dans Backlog, avec ce qui le réveille s'il y a quelque chose |
| `decide <ticket> drop --reason <texte>`                                                                             | Non : ferme le spike comme non prévu. Rien n'est supprimé                                    |
| `decide <ticket> <décision> --finish`                                                                               | Termine une décision enregistrée qui a été interrompue. Elle ne prend pas `--from`           |

- **La décision est une nouvelle révision** de la fiche de brainstorm : les précédentes restent lisibles. `--from` nomme la révision sur laquelle vous avez décidé, telle que `spike show` l'imprime.
- **Le ticket de livraison que `go` peut créer** suit la [porte SRS des tickets](/fr/cli/sf-srs) du projet : par défaut un bug (`--ticket issue`) ou une tâche interne (`--ticket task --internal`).
  Tout autre genre est refusé, et le refus nomme le ticket de rédaction. Un projet sans SRS accepte tous les genres.
- **Les deux tickets se nomment l'un l'autre** : le nouveau dit de quel spike et de quelle révision il vient, et la fiche du spike nomme le nouveau ticket.
- **Une interruption ne perd rien.** La décision est enregistrée d'abord, puis le ticket est créé, puis le spike est fermé ou déplacé. Le message dit ce qui est fait et donne la commande `--finish`.
  Chaque passage cherche le ticket de la décision avant d'en créer un, et n'en crée pas quand il ne peut pas en être sûr. Un ticket dont la création a été coupée reçoit la place sur le tableau, le
  type et la complexité qui lui manquent.
- **Une décision vaut pour le brainstorm sur lequel elle a été prise.** Si la fiche a changé depuis, la même commande demande le jeton actuel, et `--finish` est refusé : décidez à nouveau. Un `go`
  dont le ticket existe déjà fait exception, et peut toujours être terminé.
- **Deux passages au même instant** peuvent créer chacun un ticket, car un tableau n'a pas de verrou. La commande nomme alors les deux, ne ferme rien et dit quelle ligne retirer de celui que vous ne
  gardez pas.
- **Un spike qui a livré quelque chose n'est pas fermé** : `decide` refuse celui qui a une pull request, ou un enfant qui n'est pas Done.
- **Pour décider à nouveau**, un spike mis de côté (`park`) accepte toute décision. Un spike fermé est d'abord repris ([plus bas](#retrouver-et-reprendre-un-spike)). Un `go` qui a créé son ticket est
  définitif.
- Un texte peut aussi venir d'un fichier ou de l'entrée standard : `--reason-file`, `--answer-file`, `--evidence-file`.

### Retrouver et reprendre un spike

| Commande                                                                          | Ce qu'elle fait                                                                                  |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `workflow-cli.sh spike search <mot>...`                                           | Liste les spikes qui contiennent tous les mots, quel que soit leur sort, chacun avec sa décision |
| `workflow-cli.sh spike revive <ticket> --reason <ce qui a changé> --from <jeton>` | Revient sur `park`, `drop` ou `answered` : rouvre le spike et le remet In progress               |

**La recherche** porte sur le titre et sur la fiche de brainstorm. Elle imprime l'état, la décision, sa date, et sa raison ou sa réponse :

```
#12 Offline mode
  State: closed, Done
  Decision: drop, 2026-03-02
  Reason: Costs more than it brings
```

- Un mot est du texte simple, sans tenir compte de la casse ni de l'ordre. Rien n'y est une expression ni une option. Les accents doivent être ceux qui ont été saisis : `cafe` ne trouve pas `café`, et
  la même lettre enregistrée en deux caractères par un autre programme non plus.
- Toutes les révisions sont lues. Quand seule une ancienne correspond, le résultat dit laquelle. Comme pour `spike show`, une révision dont l'auteur n'est pas de confiance ne compte pas.
- **Une recherche qui n'a pas tout lu sort avec le code 1** et dit ce qui manque : la liste a échoué ou a été coupée, un spike n'a pas pu être lu, une fiche est abîmée. « No spike matches » n'est dit,
  avec le code 0, qu'une fois tous les spikes lus. Sur Jira, un spike qu'un collègue vient de créer [peut manquer](/fr/skills/tool-skills#les-spikes-dans-jira).
- **Ce qu'elle coûte.** Un brainstorm est dans les commentaires d'un ticket, qu'aucune recherche de titre ou de texte n'atteint. L'adaptateur liste les tickets du type `sf-spike` (un appel pour 100),
  puis chaque spike est lu (deux appels sur GitHub). Les autres tickets du projet ne coûtent rien : 30 spikes parmi 600 tickets font environ 65 appels.
- **Le temps qu'elle prend.** Comptez environ une seconde par spike, une estimation qui dépend du réseau : une demi-minute pour 30 spikes, environ cinq minutes pour 300. Une ligne sur la sortie
  d'erreur dit tous les 25 spikes qu'elle continue. Une recherche coupée par une limite de temps ne dit jamais qu'aucun spike ne correspond.

**La reprise** vous appartient, comme la décision : un agent délégué est refusé aux deux mêmes endroits. L'agent la lance sur votre parole.

- La reprise est une nouvelle révision, qui dit ce qui a changé et ne porte aucune décision : le `decide` suivant en est une nouvelle. Les révisions précédentes restent telles quelles, décision
  comprise.
- Après une interruption, relancez la même commande : elle retrouve sa propre révision, n'en poste pas une seconde et fait le reste. Le spike n'est annoncé rouvert qu'une fois relu ouvert et In
  progress.
- Un spike décidé `go` n'est pas repris : le refus nomme le ticket qui prend la suite. Une décision inachevée est d'abord terminée, comme celle d'un spike déplacé ou rouvert à la main.
- `update-status` ne rouvre pas un spike abandonné (`drop`) ou répondu (`answered`), et ne démarre pas un spike mis de côté : il nomme cette commande. Sinon la fiche dirait encore `drop`. Un spike
  dont la fiche ne peut pas être lue ne bouge pas non plus : relancez la commande.
- `--reason-file <fichier|->` lit la raison dans un fichier ou sur l'entrée standard.

### Transformer un ticket en spike

Une story, une tâche ou une issue se révèle parfois être une question : il n'y a rien à construire avant que quelqu'un décide. Quand vous le dites, l'agent la transforme en spike :

```bash
workflow-cli.sh spike convert <ticket> --reason "<pourquoi c'est une question>"
```

- **Le ticket reçoit le type `sf-spike` et une fiche de brainstorm.** La section Problem porte la date, le type précédent, votre raison et la description d'origine, citée. Le titre, la description, le
  statut, le jalon et le parent du ticket ne changent pas.
- **Une longue description** se poursuit dans des commentaires titrés `Original description 1a2b3c4d, part 2 of 3`, postés avant la fiche. L'empreinte distingue ses parties de celles d'une autre
  version de la description.
- **Seulement depuis Backlog ou In progress**, et pour un ticket ouvert. Sur un tableau qui garde la trace des déplacements contrôlés, comme Jira, le dernier statut contrôlé compte aussi : un ticket
  ramené à la main depuis les tests, la revue ou Done est refusé, et le message nomme le déplacement qui le reprend. Une conversion n'enregistre aucun déplacement : un ticket déplacé à la main entre
  Backlog, Ready et In progress est converti avec l'avertissement.
- **Un ticket qui a du code est refusé**, puisqu'un spike se ferme sans revue. La commande cherche une branche (sur origin ou sur votre machine), une pull request (ouverte, fermée ou fusionnée), et un
  commit qui nomme le ticket, sur n'importe quelle branche. Le refus dit ce qu'elle a trouvé.
- **Sont aussi refusés** : un epic, un ticket qui a des enfants, un ticket de rédaction de la SRS, un enfant livré par la pull request de son parent (`nature:bundled-pr`), et un projet dont le code
  n'est pas sur GitHub.
- **Ce qui ne peut pas être lu entraîne aussi un refus.** Le message le nomme, et rien n'est modifié.
- **Refusé pour un travail qui n'est pas le sien**, par exemple un commit qui ne fait que citer le ticket ? Ouvrez un spike qui renvoie vers lui : `create-ticket spike "<titre>"`.
- **Après une interruption, relancez la même commande.** Le type est donné en dernier : le ticket n'est jamais un spike sans fiche. Le second passage fait ce qui reste et ne poste rien deux fois. Si
  vous avez donné une autre raison, ou si la description a changé entre-temps, c'est une nouvelle révision de la fiche.
- **Le compte qui la lance doit compter.** Comme pour toute révision, GitHub doit le présenter comme propriétaire, membre ou collaborateur. Sinon, le ticket garde son type et la commande dit quel
  commentaire supprimer. Une appartenance privée à l'organisation peut en être la cause.
- **C'est à vous de le demander**, comme la décision : un agent délégué est refusé aux deux mêmes endroits. `assign-type <ticket> sf-spike` est refusé aussi, et nomme cette commande.

Elle ne voit pas le code qui ne nomme pas le ticket d'une façon qu'elle lit. Vérifiez vous-même ces cas :

- un enfant livré sur la branche de son parent, sans le label, et dont les commits ne nomment que le parent ;
- une pull request dont le texte ne fait que citer le ticket (`see #12`), sans un mot comme `Resolves`, `Part of` ou `Refs` devant ;
- une branche qui porte le numéro au milieu de sa description, comme `feature/offline-12-cache`, quand aucun commit ne nomme le ticket ;
- des commits qui ne sont que dans un autre clone, ou sur un dépôt distant que ce clone n'a pas récupéré. Seul `origin` est récupéré.

Elle peut aussi refuser à tort : l'URL d'une issue compte quel que soit son dépôt, une branche comme `chore/node-12` compte pour le ticket 12, et de même un commit ou un titre de pull request qui
nomme le même numéro d'un autre projet, comme le changelog d'une dépendance collé dans un message de commit.

## Autres outils

Seul un adaptateur qui déclare son contrat peut être sélectionné. `sf workflow use` et `sf new --tracker` refusent un outil dont l'adaptateur n'a pas de `capabilities` (aujourd'hui Notion et Linear)
et n'écrivent rien ; `sf new` liste un tel tracker sans le laisser choisir, et `sf status` signale un manifeste qui en nomme un comme une précondition `workflow` en échec. GitHub Projects couvre le
workflow v1 complet. Jira en couvre [une partie](/fr/skills/tool-skills#ce-qui-marche-avec-jira-aujourd-hui). Notion couvre la SRS v1 (le backend de documentation, que cela ne touche pas) sans être un
tracker de workflow.
