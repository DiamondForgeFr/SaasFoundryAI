# sf workflow

Gérez la configuration et les règles d'agent d'un workflow adaptatif en complexité. Team et Solo sont les presets v1 protégés de bout en bout ; les modèles personnalisés constituent une surface de
configuration avancée.

## Utilisation

```bash
sf workflow [subcommand] [args...]
```

## Options

| Option                           | Description                                                                                                                                                                                                                                                                           | Valeur par défaut |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `show`                           | Afficher la configuration courante                                                                                                                                                                                                                                                    | -                 |
| `use <template>`                 | Appliquer un modèle de workflow en gardant le board actuel ; `--project-url <url>` en rattache un, `--create-board` en crée un sur GitHub Projects                                                                                                                                    | -                 |
| `set-working-branch <branch>`    | Définir la branche de travail Git ; une cible de PR qui la suivait la suit encore                                                                                                                                                                                                     | -                 |
| `set-pr-target-branch <branch>`  | Définir la branche visée par les pull requests                                                                                                                                                                                                                                        | -                 |
| `set-local-ci <context...>`      | Enregistrer les statuts de commit qui doivent être verts avant la revue (garde-fou de CI locale) ; `--from-molten`, `--none` ou `--clear` à la place d'une liste                                                                                                                      | -                 |
| `set-ticket-key <KEY\|--number>` | Définir comment un ticket s'écrit : par les clés d'un projet (`PROJ-12`), ou par un numéro d'issue (`#12`), la valeur par défaut                                                                                                                                                      | -                 |
| `set-ai-rules`                   | Configurer les règles de développement des agents                                                                                                                                                                                                                                     | -                 |
| `validate`                       | Valider la configuration du workflow                                                                                                                                                                                                                                                  | -                 |
| `line list`                      | Trouver la ligne de release, la branche de travail, les lignes de milestone et les streams, dans l'ordre où ils sortent ; `--json`, `--no-network`, `--fetch`, `--timeout`                                                                                                            | -                 |
| `line gate <freeze\|release>`    | Vérifier que la milestone d'une ligne ne contient aucun ticket ouvert avant que sa branche de release soit coupée ou parte en release ; `--ticket`, `--json`, `--timeout`                                                                                                             | -                 |
| `line create`                    | Couper une ligne de milestone, de stream ou de release sur origin et la protéger ; `--milestone`, `--stream`, `--freeze`, `--ticket`, `--label`, `--dry-run`                                                                                                                          | -                 |
| `line sync`                      | Ramener chaque ligne sur la ligne qui la précède, la plus proche d'abord, avec ses branches de tickets ouvertes (rebase ou merge, jamais la ligne de release ni la branche de travail) ; `--dry-run`, `--timeout`                                                                     | -                 |
| `line move <ticket> <milestone>` | Déplacer un ticket vers la ligne d'une autre milestone : poser la milestone et retargeter sa pull request ouverte, ou appliquer à nouveau son travail fusionné sur une nouvelle branche d'une ligne précédente, avec une nouvelle pull request brouillon ; `--dry-run`, `--timeout`   | -                 |
| `line land <version\|branch>`    | Faire atterrir une ligne de milestone ou un stream sur la branche de travail : la mettre à jour, ouvrir une pull request d'atterrissage brouillon que vous fusionnez, puis retargeter les pull requests qui y vont et la supprimer ; `--stream`, `--ticket`, `--dry-run`, `--timeout` | -                 |
| `save <template>`                | Enregistrer la configuration comme modèle                                                                                                                                                                                                                                             | -                 |
| `list`                           | Lister les modèles disponibles                                                                                                                                                                                                                                                        | -                 |
| `create <template>`              | Créer un modèle de workflow                                                                                                                                                                                                                                                           | -                 |
| `delete <template>`              | Supprimer un modèle                                                                                                                                                                                                                                                                   | -                 |
| `show-template <template>`       | Afficher un modèle précis                                                                                                                                                                                                                                                             | -                 |

## Exemples

```bash
# Afficher la configuration courante
sf workflow show
```

Elle se termine par les statuts du workflow, par leur nom, dans l'ordre et l'orthographe de `workflow.statuses` (avant la 1.3.0, chacun s'affichait `[object Object]`) :

```text
📊 Workflow Statuses

  1. Backlog
  2. In progress
  3. AI testing
  4. In review
  5. Done
```

```bash
# Utiliser un modèle existant
sf workflow use my-template
```

`sf workflow use` refuse un modèle dont l'outil n'a pas de contrat d'adaptateur (aujourd'hui `notion` et `linear` : leur adaptateur n'a pas de commande `capabilities`, donc les scripts du workflow
refuseraient toute commande de ticket). Il sort en `1`, dit quels outils sont utilisables, et n'écrit rien : ni le manifeste, ni la skill de workflow. Les préréglages intégrés (`solo`, `saasfoundry`)
gardent l'outil du projet : ils sont donc refusés pour un manifeste qui en nomme déjà un. Voir [le contrat d'adaptateur](/fr/workflow/github-integration#le-contrat-d-adaptateur).

```bash
# Définir la branche de travail
sf workflow set-working-branch develop
```

```bash
# Exiger ces statuts de commit sur la tête d'une pull request avant la revue
sf workflow set-local-ci local-unit local-e2e
```

```bash
# Enregistrer les statuts local-<job> des jobs que .molten/project.json déclare
sf workflow set-local-ci --from-molten
```

```bash
# Nommer les tickets par les clés du projet PROJ (PROJ-12)
sf workflow set-ticket-key PROJ
```

```bash
# Revenir aux numéros d'issue (#12)
sf workflow set-ticket-key --number
```

Voir [Clés de ticket](#cles-de-ticket) pour ce que ces deux commandes écrivent.

```bash
# Trouver les lignes du projet et l'ordre dans lequel elles sortent
sf workflow line list
```

```bash
# La même chose, en JSON, tel que le lisent MoltenTerm et les garde-fous
sf workflow line list --json
```

```bash
# Configurer les règles des agents
sf workflow set-ai-rules
```

```bash
# Lister les modèles disponibles
sf workflow list
```

```bash
# Enregistrer la configuration courante comme modèle
sf workflow save my-template
```

## Notes

Le système adapte son niveau de contrôle à la complexité : chaque ticket est étiqueté `bug | low | medium | complex`, ce qui ajuste la profondeur de l'analyse, les validations du plan et la revue
contradictoire. Consultez le [système de workflow](/fr/workflow/introduction) pour le cycle de vie complet.

Team sépare la validation fonctionnelle (`Human testing`) de la revue de code (`In review`). Solo retire le statut Human testing distinct. Un modèle personnalisé enregistre une liste ordonnée de
statuts, mais la v1 ne génère ni documents complets ni garde-fous arbitraires pour de nouveaux noms. Étendez le skill installé avant d'en faire un contrat de livraison.

`sf workflow validate` contrôle les champs locaux du manifeste en v1 ; il ne compare pas le board distant configuré. Il signale aussi un réglage de ligne qui ne tient pas (`workflow.lines.sync`,
`land`, `streams`, et les motifs de milestone et de stream de `workflow.branchNaming`) : la CLI lit une telle valeur comme son défaut, et le dit ici. Les clés et leurs défauts sont dans
[Réglages des lignes](/fr/guide/workflow-system#reglages-des-lignes). Il signale `ci.overflow` de la même façon quand il ne tient pas, une cible qui ne nomme aucune machine déclarée comprise : la CLI
le lit alors comme « rien ne déborde » et chaque job de CI reste sur cet ordinateur ([statuts issus d'une exécution distante](/fr/workflow/github-integration#statuts-issus-d-une-execution-distante)).
Une clé autre que `to` et `when` est signalée par son nom, jamais sa valeur, et le débordement est lu sans elle ; de même pour une clé de `ci` ou de `ci.policy` que le manifeste ne porte jamais. Le
reste du bloc `ci` (`resources`, `needs`, `policy` et `placement`) est signalé dans les mêmes mots que par `sf ci placement`, une seule fois, avec ou sans bloc `workflow` : une valeur qui ne tient pas
est lue comme le défaut de sa sorte ([`sf ci`](/fr/cli/sf-ci#placement)). Une sorte de travail que les [contraintes dures](/fr/cli/sf-ci#contraintes) laissent sans ressource où tourner, et un
placement enregistré qui n'est plus ce qu'elles donnent, y sont signalés aussi, avec ce qu'il faut déclarer ou enregistrer de nouveau. La validation lit la plateforme de l'ordinateur sur lequel elle
tourne et ne demande rien à GitHub. Sa réponse peut donc dépendre de l'ordinateur : une sorte qui nomme une plateforme et qui est placée sur `local` ne rencontre cette plateforme que sur un ordinateur
qui l'a, et est signalée sur un autre (un runner de CI, la machine d'un collègue) ; placez une telle sorte sur GitHub ou sur une machine déclarée pour obtenir partout la même réponse. Que les PR d'un
fork n'aient nulle part où tourner est une constatation de `sf ci placement` seul, qui est le seul à lire la visibilité du dépôt.

### Changer de modèle (`use`)

`sf workflow use solo` et `sf workflow use saasfoundry` font passer un projet d'un preset intégré à l'autre, sur place. Le changement part du bloc `workflow` actuel du projet et ne remplace que :

- `template`, `statuses` et `issueTypes`, repris du preset ;
- `validated`, remis à `false` ;
- `projectUrl`, quand `--project-url` ou `--create-board` rattache un autre board, ou quand l'outil change. Un projet Jira n'en a pas : il est désigné par sa clé de projet et sa correspondance.

Tous les autres champs que le projet déclare sont conservés, en particulier `workingBranch`, `prTargetBranch`, `releaseBranch`, `localCi.requiredStatuses`, `requireCodeReview`, `branchNaming`, `lines`
et `commitFormat`. Un modèle enregistré (`sf workflow save`) remplace aussi l'outil et les conventions de branche, de revue et de commit qu'il contient ; il ne retire jamais un champ qu'il ne porte
pas. Son `branchNaming` est fusionné clé par clé : un motif qu'il ne porte pas, comme les motifs `milestone` et `stream` d'un modèle enregistré avant eux, reste tel que le projet l'a.

Un statut que le projet nomme déjà avec une autre casse garde l'orthographe du projet : un board dont les options s'écrivent `In progress`, `AI testing` et `In review` les garde, et le manifeste
aussi, bien que les presets les écrivent `In Progress`, `AI Testing` et `In Review`. Les noms de statuts se comparent partout sans tenir compte de la casse : la mise à jour du board compare ses
options ainsi, et `update-status` passe la cible en minuscules avant chaque garde-fou et trouve l'option du board sans tenir compte de la casse : les deux orthographes déplacent un ticket de la même
façon.

Hors du manifeste, un changement sur un projet qui a déjà un workflow ne touche que le skill `sf-workflow` et le board :

- le dossier `statuses/` du skill contient les documents du nouveau preset, et rien d'autre. Un document du preset précédent est supprimé s'il contient encore les octets écrits par la CLI (sa
  référence dans `fileHashes`, ou une version livrée) ; un document que vous avez modifié est renommé `<nom>.saasfoundry.old`, que la CLI du workflow ne lit jamais, et la commande le nomme. Un
  document qu'aucun preset ne livre, écrit pour un statut à vous, reste où il est ;
- `SKILL.md` nomme les documents de rédaction du preset installé (`2a`–`2c` en Solo, `3a`–`3c` en Team) ;
- la section « Workflow System » d'`AGENTS.md` est rafraîchie quand le fichier en a une, et jamais ajoutée ; l'écouteur de revue de PR n'est déposé que quand le projet passe à GitHub Projects ;
- un projet qui suit son harness dans `fileHashes` reçoit les références des fichiers écrits et perd celles des documents partis.

La copie partagée sous `.agents/skills/sf-workflow` suit avec `sf agents refresh --scope shared`, qui applique la même règle à chaque skill projeté : une copie que le rafraîchissement n'écrit plus est
supprimée avec sa référence quand elle contient les octets enregistrés, et conservée, puis nommée dans un avertissement à chaque rafraîchissement, quand vous l'avez modifiée.

### Configurer un projet Jira (`use`)

Pour un workflow dont l'outil est Jira, `sf workflow use <modèle>` associe aussi le workflow à un projet Jira existant. Elle ne crée et ne modifie rien dans Jira ; pour faire créer le projet, voir
[plus bas](#creer-le-projet-jira-use-create-project). Ce que le workflow sait y faire est dans [Ce qui marche avec Jira aujourd'hui](/fr/skills/tool-skills#ce-qui-marche-avec-jira-aujourd-hui).

1. **La clé du projet** (`PROJ` pour les tickets `PROJ-1`, `PROJ-2`). Elle est demandée quand le manifeste n'en a pas.
2. **La correspondance** : quel type de ticket Jira tient lieu de chaque type du workflow, lequel sert aux sous-tâches, et quel statut Jira tient lieu de chaque statut. Chaque question ne liste que ce
   que le projet contient et que le workflow peut utiliser. Le niveau, la catégorie, le statut de départ ou un nom identique peuvent donner une proposition, qui n'est que l'entrée sélectionnée de la
   liste. Pour un type, ce nom peut aussi être celui que Jira donne en français (« Tâche » pour `sf-task`). Quand plusieurs entrées conviennent, aucune n'est sélectionnée. La question sur un type
   affiche la description que le workflow en donne. Si le manifeste a déjà une correspondance pour ce projet, vous pouvez la garder et ne choisir que le reste.
3. **Le contrôle** : une fois la correspondance entière confirmée, `jira-cli.sh verify` lit le projet et dit s'il peut porter le workflow (voir
   [Vérifier le projet](/fr/skills/tool-skills#verifier-le-projet)).
4. **L'écriture**, seulement si aucun contrôle n'échoue : la correspondance, la clé du projet, commitlint et les instructions, dans les mêmes fichiers que [`set-ticket-key`](#cles-de-ticket). Dans
   tous les autres cas, Ctrl-C compris, aucun fichier du projet ne change.
5. **Les fichiers qui suivent l'outil** : l'adaptateur Jira dans `.claude/skills` et, dans chaque application d'un projet multirepo, l'adaptateur, le skill de workflow et la section workflow de ses
   instructions. Un fichier manquant est remis. Un fichier que vous avez modifié est gardé, avec la nouvelle version à côté, dans `<fichier>.saasfoundry.new`. La commande nomme chaque fichier gardé et
   chaque application qu'elle n'a pas pu terminer, par exemple une application qui n'est pas clonée ici : réglez ce point, puis relancez la commande à la racine du projet.

Dans un monorepo, la copie du skill et de l'adaptateur que contient chaque application suit aussi. Quitter Jira pour GitHub Projects met à jour les mêmes fichiers, et une exécution qui n'a pas pu
finir est terminée par la suivante. L'adaptateur Jira reste dans `.claude/skills/sf-tool-jira`, et vous pouvez le supprimer.

Dans un projet dont SaaSFoundryAI gère le harness, les commandes de l'adaptateur Jira qui ne font que lire sont ajoutées aux permissions de `.claude/settings.json` ; celles qui écrivent demandent
toujours. Il en va de même pour `provision`, et pour `normal-text`, qui affiche le fichier qu'on lui donne.

| Option                | Effet                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `--pr-listener`       | Installe [le job qui suit les pull requests](#le-job-qui-suit-les-pull-requests), sans rien demander à son sujet.                      |
| `--project-key <KEY>` | La clé du projet Jira. Elle remplace celle du manifeste, et la correspondance de l'ancien projet est alors laissée de côté.            |
| `--mapping <fichier>` | Un fichier JSON qui contient le bloc `workflow.jira` : `statuses`, `types` et `subtaskType`. Rien n'est demandé sur la correspondance. |

Sans terminal, la commande ne demande rien. Elle utilise `--mapping`, ou la correspondance du manifeste quand elle couvre le nouveau modèle. Sinon, elle affiche sur stdout le bloc avec ce qu'elle peut
proposer, sur stderr les choix pour chaque identifiant vide et la commande à lancer, et n'écrit rien. Un agent de code les montre au développeur, qui confirme chaque identifiant.

La commande sort en `0` quand le workflow est appliqué, en `2` quand quelque chose manque, est refusé ou n'est pas confirmé, ou quand un contrôle échoue, et en `1` quand Jira n'a pas pu être contrôlé
(pas d'identifiants, jeton refusé, pas de réseau) ou quand les options sont fausses. Elle sort aussi en `1` quand l'étape 5 a échoué : la correspondance est alors déjà écrite, et la sortie nomme ce
qui reste à faire. Un dossier d'application qui est lui-même un lien laisse `0`, comme une application absente, car il appartient à un autre dépôt local ; un lien à l'intérieur d'une application est
un échec. `--project-url` et `--create-board` sont refusées pour Jira, et les options ci-dessus pour tout autre outil.

La commande ne demande jamais le site Jira, l'e-mail ni le jeton, et n'en écrit aucun. L'adaptateur les lit dans l'environnement, le trousseau du système, l'entrée de `sf tools add atlassian` ou un
`.env` ignoré par Git : voir [Se connecter à Jira](/fr/skills/tool-skills#se-connecter-a-jira).

### Le job qui suit les pull requests

Une fois un workflow sur Jira écrit, la commande demande, dans un terminal, si les pull requests doivent déplacer les tickets toutes seules. La réponse est Non tant que vous ne tapez pas oui : il faut
à ce job un jeton Jira dans les secrets de GitHub, que toute personne qui peut pousser une branche peut lire. Lisez
[Les pull requests qui déplacent les tickets](/fr/skills/tool-skills#les-pull-requests-qui-deplacent-les-tickets) avant de répondre : la page dit quel jeton prendre et ce qu'il faut couper dans Jira.

Le job est `.github/workflows/pr-review-sync.yml`, dans chaque dépôt du projet :

| Le fichier aujourd'hui                  | Vous répondez Oui, ou donnez `--pr-listener`               | Vous répondez Non                     | Ni terminal, ni option                 |
| --------------------------------------- | ---------------------------------------------------------- | ------------------------------------- | -------------------------------------- |
| Aucun                                   | Écrit                                                      | Rien                                  | Rien : une ligne nomme `--pr-listener` |
| Celui de GitHub Projects, tel que livré | Remplacé par celui de Jira                                 | Supprimé, car il échouerait avec Jira | Gardé, avec un avertissement           |
| Un fichier que vous avez modifié        | Gardé, avec celui de Jira dans `<fichier>.saasfoundry.new` | Gardé, avec un avertissement          | Gardé, avec un avertissement           |
| Celui de Jira                           | Gardé. La question n'est pas reposée                       |                                       | Gardé                                  |

Un Non n'est enregistré nulle part : l'exécution suivante demande de nouveau. Ctrl-D vaut Non, et Ctrl-C s'arrête à la question : dans les deux cas, le workflow est appliqué. Quand le job a été
demandé et qu'un dépôt du projet ne l'a pas reçu, la commande le nomme et sort en `1`. Une app absente, ou qui est un lien, est nommée aussi et laisse `0`. Un agent de code ne donne `--pr-listener`
que si le développeur a dit oui.

De retour sur GitHub Projects, un dépôt reçoit le job de GitHub Projects à la place de celui de Jira, avec les mêmes règles, et rien n'est demandé. Un projet déjà sur GitHub Projects qui a supprimé
son job ne le reçoit pas de nouveau. `sf new` avec un workflow Jira n'installe aucun job et ne demande rien : lancez `sf workflow use <modèle> --pr-listener` dans le projet.

### Créer le projet Jira (`use --create-project`)

Avec `--create-project`, la commande crée d'abord le projet Jira : un projet Kanban géré par l'équipe, avec les statuts du modèle Solo ou du modèle d'équipe, un seul workflow où chaque statut est
accessible depuis tous les autres, et les versions activées. Elle écrit ensuite elle-même la correspondance, et vérifie le projet avec `verify`.

```bash
sf tools add atlassian my-admin   # le compte qui administre Jira, pour la mise en place seulement
sf workflow use solo --create-project --project-key PROJ --project-name "Mon projet" --account my-admin
```

| Option                 | Effet                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--project-key <KEY>`  | La clé du nouveau projet : 2 à 10 lettres majuscules et chiffres. Sans elle, celle du manifeste si aucun projet ne lui est associé, sinon une question. |
| `--project-name <nom>` | Son nom, 80 caractères au plus. Demandé s'il manque.                                                                                                    |
| `--account <compte>`   | Le libellé du compte qui administre Jira. Demandé s'il manque. Ce doit être un autre compte que celui de tous les jours, `skillsAccounts.jira`.         |
| `--dry-run`            | Affiche chaque appel qu'une création enverrait, et ne crée rien.                                                                                        |

Dans un terminal, `sf workflow use <modèle>` sans clé ni option demande s'il faut associer un projet existant ou en créer un.

**Vous seul créez un projet.** La commande montre ce qu'elle va créer, puis vous demande d'en taper la clé : toute autre réponse annule. Si le projet utilise déjà un projet Jira ou un tableau GitHub,
elle dit lequel reste derrière. Sans terminal, pour un agent de code, un script ou un tube, elle affiche le plan et la commande à taper, et sort en `2`. Aucune option ne répond à votre place, et la
[garde](./sf-agents.md#la-creation-d-un-projet-jira) refuse la commande à un agent.

**Deux comptes.** Le compte de mise en place sert à la création et à rien d'autre, et son libellé n'est écrit dans aucun fichier. Le projet vit ensuite avec le compte de tous les jours. La commande
vous avertit quand les deux portent le même jeton. Voir [Ce que demande une création](/fr/skills/tool-skills#ce-que-demande-une-creation).

**Ce qui reste à faire à la main**, listé à la fin :

- les colonnes du tableau, dans l'ordre donné : Atlassian n'a pas d'appel public qui les écrive ;
- un type pour les spikes, si vous en voulez un. Ajoutez-le dans Jira, puis lancez `sf workflow use <modèle> --project-key <KEY>` et choisissez-le pour `sf-spike` ;
- qui voit le projet : un nouveau projet est ouvert à toutes les personnes du site Jira.

Les types sont trouvés par leur niveau et leur nom anglais. Quand Jira les donne dans une autre langue, la commande demande à quoi correspondent les autres, par exemple pour `sf-task`. En français,
elle propose le type dans la question, et vous le confirmez.

**Quand la création se passe mal**, le message dit ce qu'il y a dans Jira :

| Ce qui s'est passé                                  | Ce que la commande a fait                                                                     | Que faire                                                                                                                        |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Un refus avant la création                          | Rien créé : les fichiers du projet, les deux comptes, la clé et le nom sont contrôlés d'abord | Corrigez ce qui est nommé                                                                                                        |
| Le workflow n'a pas pu être construit               | Mis son projet dans la corbeille de Jira, où il reste 60 jours                                | Corrigez la cause, puis prenez une autre clé, ou supprimez d'abord le projet définitivement dans la corbeille : la clé est tenue |
| Il contient un ticket, ou vous avez fait Ctrl-C     | Laissé le projet                                                                              | Regardez-le dans Jira, puis associez-le ou supprimez-le                                                                          |
| Jira n'a pas répondu                                | Ne sait pas s'il y en a un                                                                    | Cherchez la clé dans Jira avant toute autre chose                                                                                |
| Le projet existe, et le manifeste n'a pas été écrit | Nommé le projet                                                                               | `sf workflow use <modèle> --project-key <KEY>`. Relancer la création retrouve le projet et n'en crée pas d'autre                 |
| `verify` a échoué                                   | Gardé le projet et sa correspondance                                                          | Corrigez ce qui est nommé, puis relancez `verify`                                                                                |

Elle sort en `0` quand le projet est créé, enregistré et vérifié, ou quand `--dry-run` n'a rien trouvé à refuser, en `2` pour un refus, une autre réponse que la clé, l'absence de terminal ou un
contrôle qui échoue, et en `1` pour tout le reste.

### Garde-fou de CI locale (`set-local-ci`)

Avec GitHub Projects, une pull request ouverte pour la revue (`create-pr` sans `--draft`), marquée prête (`ready-pr`) ou passée en Human testing exige que la vérification que le placement exécute soit
verte sur son commit de tête exact : l'endroit où elle tourne est `ci.placement.prReady` (`sf ci placement`), et le garde-fou le suit. Placée sur cet ordinateur, ou sur une machine qu'un exécuteur
pilote, la vérification est celle des statuts de CI locale du projet ; placée sur GitHub, ou sur une machine enregistrée comme runner auto-hébergé, ce sont les vérifications de statut obligatoires de
la branche de base (voir [La porte de la pull request prête](/fr/workflow/github-integration#la-porte-de-la-pull-request-prete), et `sf workflow show` affiche le garde-fou qui s'applique, sous
l'intitulé `Pull-request-ready gate:` quand il lit GitHub). Ces statuts viennent de l'une de trois sources, dans cet ordre, et `sf workflow show` ainsi que `sf status` indiquent laquelle s'applique :

1. **Le manifeste** : `workflow.localCi.requiredStatuses`. Il l'emporte toujours. `set-local-ci <context...>` enregistre une liste explicite (ni vide, ni doublon).
2. **Un pipeline Molten** : la clé étant absente, `.molten/project.json` déclare au moins un job dans `ci.jobs` et `"ci": { "statuses": "github" }`. Chaque job `<nom>` publie le statut `local-<nom>`,
   et tous sont exigés. La liste est dérivée à chaque exécution : un job ajouté au pipeline est exigé aussitôt.
3. **Aucune des deux** : le statut `AI testing / Local CI`, que l'agent publie avec `workflow-cli.sh ai-status <ticket> "Local CI" success` une fois la suite propre au projet verte.

| Commande                     | Effet                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `set-local-ci <context...>`  | Enregistre la liste. Le manifeste l'emporte alors sur les deux autres sources.                                                                                                         |
| `set-local-ci --from-molten` | Enregistre la liste `local-<job>` de `.molten/project.json`. Refusé quand le fichier manque, est mal formé, ne déclare aucun job ou ne publie pas vers GitHub. La liste est **figée**. |
| `set-local-ci --none`        | Enregistre une liste vide : un « ce projet n'a pas de CI locale » délibéré. Le garde-fou affiche un avis et ne vérifie rien.                                                           |
| `set-local-ci --clear`       | Retire `workflow.localCi` : le garde-fou dérive de nouveau sa liste (source 2, puis 3).                                                                                                |

Une liste enregistrée est figée : un job ajouté ensuite à `.molten/project.json` n'est exigé qu'une fois la liste enregistrée de nouveau (`--from-molten`), ou après `--clear` pour suivre le pipeline.
Tant qu'un pipeline qui publie vers GitHub exécute un job dont la liste omet le statut `local-<job>`, `sf status` et `sf workflow show` terminent la ligne du garde-fou de CI locale par un
avertissement qui nomme ces statuts. La commande écrit un champ qui existe déjà dans le manifeste : aucune migration de manifeste. Versionnez la modification avec votre branche. Le garde-fou
s'applique partout où le code est sur GitHub, quel que soit l'outil des tickets ; ailleurs, la commande dit que rien ne l'applique.

### Clés de ticket

`sf workflow set-ticket-key` définit comment s'écrivent les tickets du projet. Un projet sans ce champ utilise les numéros d'issue, et rien ne change pour lui.

|               | Numéros d'issue (par défaut) | Clés (`set-ticket-key PROJ`)               |
| ------------- | ---------------------------- | ------------------------------------------ |
| Branche       | `feature/12-login`           | `feature/PROJ-12-login`                    |
| Commit        | `feat(#12): add the login`   | `feat(PROJ-12): add the login`             |
| Dans le corps | `Resolves #12`               | `Resolves PROJ-12`                         |
| Manifeste     | pas de `workflow.ticketKey`  | `{ "style": "key", "projectKey": "PROJ" }` |

Un dépôt a une seule clé de projet, en majuscules : une lettre, puis des lettres, des chiffres ou `_`. Les clés sont refusées avec `github-projects`, dont les tickets sont des issues GitHub. Un projet
Jira en demande une, que [`sf workflow use`](#configurer-un-projet-jira-use) vous demande. Un projet dont `workflow.tool` vaut `none` peut aussi utiliser des clés : ses hooks contrôlent les branches
et les commits.

La commande change tout ceci ensemble, ou rien du tout :

- `workflow.ticketKey` et `workflow.commitFormat.pattern` dans le manifeste, et dans les manifestes des applications d'un projet multirepo ;
- la configuration commitlint que la CLI a générée. Avec des clés, elle refuse aussi un `#` dans l'en-tête d'un commit, sauf le `(#45)` que GitHub ajoute à un commit squashé ;
- les phrases que la CLI a écrites dans `AGENTS.md` et `README.md` sur le format des commits, et la clé de projet dans la section workflow quand `workflow.tool` vaut `jira` ;
- le garde-fou de branche, `.husky/workflow-branch-guard.mjs`, quand une version antérieure l'a généré.

Un fichier généré que vous avez modifié est conservé, et la nouvelle version est posée à côté sous le nom `<fichier>.saasfoundry.new`. Un fichier que la CLI n'a pas généré, ou qu'elle atteint par un
lien, n'est pas écrit : la commande le nomme et dit quoi y changer. Terminez d'abord le travail ouvert : une branche ou une pull request nommée d'après un ticket écrit de l'autre façon n'est plus
reconnue. Dans un projet multirepo, lancez la commande à la racine du projet.

Une application d'un projet multirepo garde son propre outil et son propre board, sauf si son outil refuse les clés ou si la racine est sur Jira : elle prend alors ceux de la racine, et la commande
nomme ce que l'application perd.

Si une exécution est interrompue, ou si le champ a été posé à la main, relancez la commande avec l'un ou l'autre style : elle compare les fichiers à ce style et termine le changement.

`sf workflow use` avec un modèle GitHub Projects ramène un projet à clés aux numéros d'issue, dans les mêmes fichiers. Tout autre modèle garde la clé.

| Code de sortie | Signification                                                                                                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`            | Le projet est comme demandé (changé maintenant, ou déjà). La commande nomme chaque fichier qui vous reste à changer                                                                                                                                    |
| `2`            | Refus, et rien n'a été écrit : une valeur qui n'est pas une clé de projet, des clés avec GitHub Projects, pas de workflow, un manifeste illisible, un `.saasfoundry.new` qui est un lien ou que quelqu'un a modifié, ou une application d'un multirepo |
| `1`            | Une étape a échoué et chaque fichier a été remis comme il était. Si l'un n'a pas pu l'être, ou si le contrôle final du manifeste a échoué, le message le dit                                                                                           |

### Trouver les lignes (`line list`)

```bash
sf workflow line list [--json] [--no-network] [--fetch] [--timeout <s>]
```

| Option         | Effet                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--json`       | Imprimer le rapport en JSON (`schemaVersion` 1, `schemas/lines.schema.json`) au lieu d'un tableau                                                                                          |
| `--no-network` | Ne pas demander les milestones à l'outil de tickets : les lignes sont déduites des noms de branches, ordonnées par version, et aucune n'est confirmée                                      |
| `--fetch`      | Lancer d'abord `git fetch --prune origin`, pour voir les branches poussées par d'autres. Jamais fait autrement. Refusé avec `--no-network`                                                 |
| `--timeout`    | Secondes dont chaque appel à l'outil de tickets dispose, un entier de 1 à 600 (15 par défaut). Un appel qui n'a pas fini est rapporté `failed` avec un avertissement, sans qu'on l'attende |

La commande lit les branches du dépôt (ce clone et `origin`) et les milestones par l'outil de tickets du projet (`workflow-cli.sh milestone list --state open --json`, puis `--state closed` seulement
quand une branche nomme une version qui n'a pas de milestone ouverte). Elle ne modifie rien. Un outil de tickets sans liste de milestones laisse les lignes déduites des noms de branches, comme
`--no-network`, et le rapport le dit. MoltenTerm interroge avec `--no-network` et confirme avec le réseau à la demande, pour qu'un outil de tickets lent ou injoignable ne retienne jamais une
interrogation. Le tableau imprime chaque branche, titre et message avec ses caractères de contrôle remplacés par `?`. Le JSON compte aussi l'écart de chaque ligne avec la ligne qui la précède, par
contenu (`ahead` et `behind`, lus dans l'historique de ce clone, donc présents aussi avec `--no-network`) ; le tableau laisse ces comptes à [`sf status`](./sf-status.md#lignes).

| Code de sortie | Sens                                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`            | Les lignes ont été résolues, avertissements compris                                                                                          |
| `2`            | Le rapport contient un problème `error` (deux lignes de release, deux milestones d'une même version…). Il est tout de même imprimé en entier |
| `1`            | Les lignes n'ont pas pu être lues (pas un dépôt git), ou la commande est mal utilisée. Rien n'est imprimé sur stdout                         |

Les règles, les champs du rapport, chaque code de problème et quoi faire sont dans [Trouver les lignes](/fr/guide/workflow-system#trouver-les-lignes).

La CLI du workflow lit ce rapport pour créer la branche d'un ticket depuis sa ligne et ouvrir sa pull request vers elle (`workflow-cli.sh base-branch <ticket>`, et `create-pr`). Ce qu'elle décide et
quand elle refuse sont dans [Créer la branche d'un ticket depuis sa ligne](/fr/guide/workflow-system#creer-la-branche-d-un-ticket-depuis-sa-ligne).

**Sur Jira**, les commandes `line` fonctionnent comme sur GitHub Projects. Une milestone est une version du projet Jira : sa date de sortie est l'échéance, et elle est fermée une fois sortie ou
archivée. Un ticket s'écrit par sa clé (`PROJ-12`). Les branches et les pull requests restent sur GitHub. Avant une release, lisez ce que
[la recherche de Jira peut manquer](/fr/skills/tool-skills#lire-les-versions).

GitHub Projects fournit le workflow V1 complet. L'adaptateur Jira en couvre [une partie](/fr/skills/tool-skills#ce-qui-marche-avec-jira-aujourd-hui), et celui de Linear est expérimental ; Notion est
le backend SRS V1 complet, et non un gestionnaire de workflow complet.

### La porte de la milestone (`line gate`)

```bash
sf workflow line gate <freeze|release> [<version|branche>] [--ticket <id>] [--json] [--timeout <s>]
```

Avant que la branche de release d'une version soit coupée (`freeze`) ou parte en release (`release`), vérifier que la milestone de sa ligne ne contient aucun ticket ouvert. Elle demande à l'outil de
tickets les milestones ouvertes, puis les tickets ouverts de l'unique milestone qui porte le titre de la version (`workflow-cli.sh milestone list --state open --json`, puis
`milestone open-tickets <titre> --json`). Elle ne modifie rien.

| Option          | Effet                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<version>`     | `freeze` : la version à geler, `1.6.0` ou `v1.6.0`. La milestone active de la branche de travail à défaut                                                                 |
| `<branche>`     | `release` : la branche de release (`rc-1.6.0`). La ligne de release à défaut                                                                                              |
| `--ticket <id>` | Le ticket de release : il est ouvert pendant que sa ligne part en release, donc ni lui ni les tickets qui le portent (son Epic, en remontant les parents) ne sont comptés |
| `--json`        | Imprimer le verdict en JSON (`schemaVersion` 1, `schemas/line-gate.schema.json`) au lieu d'un texte                                                                       |
| `--timeout`     | Secondes dont chaque appel à l'outil de tickets dispose, un entier de 1 à 600 (15 par défaut). Un appel qui n'a pas fini est rapporté, sans qu'on l'attende               |

| Code de sortie | Sens                                                                                                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`            | Elle peut continuer : la milestone est vide, ou la ligne n'est liée à aucune milestone (aussi un outil de tickets sans milestones)                                                     |
| `2`            | Elle est refusée : la milestone contient des tickets ouverts (chacun listé, avec trois issues : le déplacer, l'annuler ou le terminer), ou deux milestones ouvertes portent la version |
| `1`            | La porte n'a pas pu trancher (le verdict est imprimé, et ne pas savoir, c'est refuser), ou la commande est mal utilisée. Un mauvais usage n'imprime rien sur stdout                    |

`workflow-cli.sh ready-pr <ticket>` lance lui-même la porte `release` avant de marquer une pull request de release prête, et `line create --freeze` lance lui-même la porte `freeze` avant de couper la
branche de release. Les règles, les raisons, les champs du verdict et ce qui n'est pas contrôlé sont dans [La porte de la milestone](/fr/guide/workflow-system#la-porte-de-la-milestone).

### Créer une ligne (`line create`)

```bash
sf workflow line create --milestone <version> [--dry-run] [--timeout <s>]
sf workflow line create --stream <nom> [--label <label>] [--dry-run] [--timeout <s>]
sf workflow line create --freeze [<version>] [--ticket <id>] [--dry-run] [--timeout <s>]
```

Couper une ligne sur origin à partir de ce qu'origin possède, la protéger et, pour un stream, créer son label et le déclarer. Elle imprime son plan avant de modifier quoi que ce soit, et `--dry-run`
s'arrête là.

| Option            | Effet                                                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--milestone <v>` | Couper `milestone/<version>` depuis la ligne qui la précède dans l'ordre des releases, sinon depuis la branche de travail. La version demande une milestone ouverte et vient après la version active |
| `--stream <nom>`  | Couper `stream/<nom>` depuis la branche de travail, créer son label dans l'outil de tickets et l'ajouter à `workflow.lines.streams` de ce checkout, sans le commiter                                 |
| `--freeze [<v>]`  | Couper `rc-<version>` depuis la branche de travail, seulement une fois la porte de la milestone passée. La milestone active de la branche de travail si aucune version n'est donnée                  |
| `--ticket <id>`   | `--freeze` : le ticket de release, que la porte met à part comme ce qui le porte                                                                                                                     |
| `--label <label>` | `--stream` : le label que portent ses tickets (`stream:<nom>` par défaut)                                                                                                                            |
| `--dry-run`       | Tout lire et imprimer le plan ; rien n'est poussé, protégé, étiqueté ni écrit                                                                                                                        |
| `--timeout`       | Secondes dont chaque appel à l'outil de tickets dispose, un entier de 1 à 600 (15 par défaut)                                                                                                        |

| Code de sortie | Sens                                                                                                                                                                                                      |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`            | La ligne existe sur origin avec la protection qu'il lui faut (ou c'était un essai à blanc)                                                                                                                |
| `2`            | Une règle l'a refusée et rien n'a été modifié (version hors d'ordre, ligne déjà là, milestone manquante, porte refusée)                                                                                   |
| `1`            | Mauvais usage, ou elle n'a pas pu trancher, ou une étape a échoué : le rapport liste ce qui est en place et la commande qu'un administrateur lance pour la protection ; la même commande termine le reste |

La commande demande avant de s'exécuter dans Claude Code, et le hook de garde refuse à un agent délégué toutes ses formes sauf `--dry-run`. Le plan, la protection qu'elle écrit (rulesets
`SaaSFoundry lines: release` et `SaaSFoundry lines: milestone and stream`), le label et l'entrée de manifeste d'un stream et ce que fait une relance sont dans
[Créer une ligne](/fr/guide/workflow-system#creer-une-ligne).

### Garder les lignes à jour (`line sync`)

```bash
sf workflow line sync [--dry-run] [--timeout <s>]
```

Ramener chaque ligne sur la ligne qui la précède, la plus proche d'abord (la branche de travail, la milestone +1, la milestone +2, les streams), avec les branches de tickets ouvertes qui suivent une
ligne rebasée. `workflow.lines.sync` choisit comment : `rebase` (par défaut) rejoue la ligne avec `git rebase --update-refs` et la pousse avec un `--force-with-lease` explicite, `merge` fusionne la
ligne précédente dedans et pousse une avance rapide sous le même lease. La ligne de release et la branche de travail ne sont jamais écrites. Elle imprime son plan avant d'agir, et `--dry-run` s'arrête
là. Les commits qu'elle rejoue ne sont pas signés.

| Option      | Effet                                                                                                                                                                                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run` | Tout lire et imprimer le plan ; rien n'est rebasé, fusionné ni poussé                                                                                                                                                                                      |
| `--timeout` | Secondes dont chaque appel à l'outil de tickets, à la liste des pull requests ouvertes et à l'API GitHub dispose, un entier de 1 à 600 (15 par défaut ; l'API GitHub en a 30 au moins). Il ne borne pas git : un fetch et un push ont leurs propres bornes |

| Code de sortie | Sens                                                                                                                                                                                                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`            | Chaque ligne est sur la ligne qui la précède (synchronisée maintenant, ou déjà), ou c'était un essai à blanc qui peut aller de l'avant                                                                                                                   |
| `2`            | Une règle l'a refusée, un conflit a arrêté la cascade à une ligne (ce qui a été poussé avant reste, et une relance reprend à partir de là), ou une branche de ticket est entrée en conflit et vous est laissée (la ligne et les autres ont été poussées) |
| `1`            | Mauvais usage, ou elle n'a pas pu trancher (milestones, pull requests ouvertes, branche par défaut d'origin, clone superficiel, git plus ancien que 2.38 en mode rebase), ou une étape a échoué (un push refusé, un lease perdu) : une relance continue  |

La commande demande avant de s'exécuter dans Claude Code, et le hook de garde refuse à un agent délégué toutes ses formes sauf `--dry-run`. Le travail se fait dans un dépôt jetable : ce checkout et
ses branches locales ne sont jamais touchés. Ce qui n'est jamais poussé, comment un conflit est rapporté et ce que font les autres clones ensuite sont dans
[Garder les lignes à jour](/fr/guide/workflow-system#garder-les-lignes-a-jour).

### Déplacer un ticket vers une autre ligne (`line move`)

```bash
sf workflow line move <ticket> <milestone> [--dry-run] [--timeout <s>]
```

Déplacer un ticket vers la ligne d'une autre milestone, avec son travail. `<ticket>` est le numéro de l'issue, ou sa clé sur Jira (`PROJ-12`), `<milestone>` la version d'une milestone ouverte (`1.8.0`
ou `v1.8.0`). Une pull request ouverte est retargetée vers la ligne de la milestone, sa base relue sur la forge, quand la pull request y montre les commits du ticket et rien d'autre. Un travail
fusionné en un seul commit de squash sur une ligne suivante est cherry-pické sur une nouvelle branche de la ligne précédente, avec une nouvelle pull request brouillon ; le ticket repasse en AI testing
s'il était fermé ou en Done. Un travail qui serait livré plus tôt que ne le dit sa milestone est refusé. Elle imprime son plan avant d'agir, et `--dry-run` s'arrête là. La commande ne réécrit jamais
une branche : un rebase dont un déplacement a besoin est imprimé pour que vous le lanciez.

| Option      | Effet                                                                                                                                                             |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--dry-run` | Tout lire et imprimer le plan ; rien n'est retargeté, poussé, ouvert ni écrit (le cherry-pick est essayé dans un dépôt jetable)                                   |
| `--timeout` | Secondes dont chaque appel à l'outil de tickets dispose, un entier de 1 à 600 (15 par défaut). Il ne borne pas git : un fetch et un push ont leurs propres bornes |

| Code de sortie | Sens                                                                                                                                                                                              |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`            | Le ticket est dans la milestone et son travail est en route vers la ligne (déplacé maintenant, ou déjà), ou c'était un essai à blanc qui peut aller de l'avant                                    |
| `2`            | Une règle l'a refusée et rien n'a été changé (y compris un cherry-pick qui entre en conflit, trouvé avant que rien ne soit poussé)                                                                |
| `1`            | Mauvais usage, ou elle n'a pas pu trancher (et rien n'a été changé), ou une étape a échoué après qu'une autre a réussi : le rapport dit ce qui est en place, et la même commande termine le reste |

La commande demande avant de s'exécuter dans Claude Code, et le hook de garde refuse à un agent délégué toutes ses formes sauf `--dry-run`. Ce qu'elle fait pour chaque endroit où peut se trouver le
travail, les refus, et comment une relance termine le reste sont dans [Déplacer un ticket vers une autre ligne](/fr/guide/workflow-system#deplacer-un-ticket-vers-une-autre-ligne).

### Faire atterrir une ligne (`line land`)

```bash
sf workflow line land <version|branch> [--ticket <id>] [--dry-run] [--timeout <s>]
sf workflow line land --stream <name> [--ticket <id>] [--dry-run] [--timeout <s>]
```

Faire atterrir une ligne de milestone, ou un stream, sur la branche de travail. `<version>` est `1.7.0`, `v1.7.0` ou la branche elle-même (`milestone/1.7.0`). La commande **ne fusionne jamais** : la
branche de travail est protégée par une pull request. Le premier lancement met la ligne à jour sur la branche de travail (un rebase, ou un merge quand `workflow.lines.sync` vaut `merge`), la pousse
avec un bail, ouvre une pull request d'atterrissage **brouillon** et s'arrête, en nommant la commande `gh pr merge` que demande `workflow.lines.land`. Après votre fusion, la même commande retargete
vers la branche de travail les pull requests qui vont encore dans la ligne, et supprime la ligne. Une ligne de milestone est refusée tant qu'une milestone qui la précède est ouverte ou qu'une ligne de
release est ouverte ; un stream est refusé tant qu'une milestone qu'il possède est ouverte. Ces règles valent pour le premier lancement : une fois l'atterrissage fusionné, une ligne de release coupée
ou une milestone fermée depuis n'arrête pas le second lancement. Une ligne dont tous les patchs sont sur la branche de travail sans pull request fusionnée n'est pas supprimée : la pull request
d'atterrissage est ouverte, et vous la fusionnez ou la fermez. Juste avant de retargeter, la commande demande à origin où est la ligne, et une ligne qui a bougé depuis sa vérification arrête le
lancement.

| Option      | Effet                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--stream`  | Faire atterrir le stream de ce nom au lieu d'une version, en dehors de l'ordre des releases                                                                                                                         |
| `--ticket`  | Nommer un ticket dans le titre de la pull request d'atterrissage (`chore(#<id>): land ...`) ; aucun n'est exigé                                                                                                     |
| `--dry-run` | Tout lire et imprimer le plan ; rien n'est rebasé, poussé, ouvert, retargeté ni supprimé                                                                                                                            |
| `--timeout` | Secondes dont chaque appel à l'outil de tickets et à l'API GitHub dispose, un entier de 1 à 600 (15 par défaut ; l'API GitHub en a 30 au moins). Il ne borne pas git : un fetch et un push ont leurs propres bornes |

| Code de sortie | Sens                                                                                                                                                                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`            | La pull request d'atterrissage est ouverte et attend votre fusion, ou la ligne a atterri et est supprimée (ou l'était), ou c'était un essai à blanc qui peut aller de l'avant                                                                                |
| `2`            | Une règle l'a refusée et rien n'a été changé (une milestone qui la précède est ouverte, une ligne de release est ouverte, la release n'est pas ramenée, une règle de la forge refuse le push ou la suppression, la ligne a grandi après sa fusion)           |
| `1`            | Mauvais usage, ou elle n'a pas pu trancher (la forge, les milestones, l'historique), ou la mise à jour finale entre en conflit, ou une étape a échoué après qu'une autre a réussi : le rapport dit ce qui est en place, et la même commande termine le reste |

La commande demande avant de s'exécuter dans Claude Code, et le hook de garde refuse à un agent délégué toutes ses formes sauf `--dry-run`. Les refus, la façon dont la ligne rejoint la branche de
travail, ce qui est poussé et comment, et ce que font les vérifications de revue et de fusion d'une pull request d'atterrissage sont dans
[Faire atterrir une ligne](/fr/guide/workflow-system#faire-atterrir-une-ligne).

## Voir aussi

- [Commandes du CLI](/fr/cli/sf-new)
- [Démarrage rapide](/fr/getting-started/quick-start)
