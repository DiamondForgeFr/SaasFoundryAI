# sf ci

Où s'exécute chaque sorte de travail de CI, et les suites de tests complètes des agents délégués gardées dans une limite.

`sf ci placement`, `sf ci policy set` et `sf ci resources list` disent où tourne la CI du projet : les tests de l'agent pendant qu'il code, la vérification « PR prête », les suites complètes de nuit
et les builds de release, chacun sur GitHub, sur cet ordinateur ou sur une machine que vous prêtez. Le choix est le vôtre et il est enregistré dans `.saasfoundry.json` : le changer plus tard ne
demande pas de réécrire des workflows à la main. Voir [Placement](#placement), [Politique](#politique) et [Ressources](#ressources).

Plusieurs agents construisent des tickets en même temps, chacun dans son worktree du même clone. Chacun lance les suites complètes à la fin de son test IA, et deux ou trois suites complètes sur un
même ordinateur se disputent chaque cœur et se ralentissent mutuellement. `sf ci queue` fait attendre les exécutions dans une file : au plus N vont en même temps dans le clone, la validation locale
lourde avant les suites, premier arrivé premier servi dans chaque étape.

## Usage

```bash
sf ci placement [--json]
sf ci policy set fixed <resource> [--yes] [--dry-run] [--json]
sf ci resources list [--json]
sf ci queue run [--ticket <n>] [--stage local-ci|suites] [--wait <minutes>] [--no-wait] [--no-reuse] -- <command...>
sf ci queue status [--json]
sf ci queue limit <n|default>
```

`run` prend la commande et ses arguments après `--`. Elle les lance sans shell : une chaîne comme `npm test && npm run lint` fait deux exécutions, à mettre en file chacune.

## Les verbes

| Verbe            | Ce qu'il fait                                                                                                                                                       | Permission pour un agent                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `placement`      | Affiche, pour chaque sorte de travail, la ressource où il tourne et pourquoi. `--json` donne la même chose sous forme d'objet versionné                             | Autorisé                                                          |
| `policy set`     | Montre le placement qu'une politique donne et écrit `ci.policy` et `ci.placement` dans `.saasfoundry.json` une fois que vous l'avez validé                          | Demande, et le hook de garde refuse l'exécution réelle à un agent |
| `resources list` | Liste GitHub, cet ordinateur et les machines que vous prêtez, avec ce que chacune engage. `--json` donne la même chose sous forme d'objet versionné                 | Autorisé                                                          |
| `queue run`      | Attend un créneau, lance la commande, libère le créneau et sort avec le code de la commande                                                                         | Demande : elle lance n'importe quelle commande                    |
| `queue status`   | Affiche la limite et son origine, les occupants, la file dans l'ordre et les dernières exécutions vertes. `--json` donne la même chose sous forme d'objet versionné | Autorisé                                                          |
| `queue limit`    | Enregistre N dans `modules.harness.tests.maxConcurrentFullRuns` de `.saasfoundry.json`. `default` retire la clé, ce qui signifie une exécution à la fois            | Demande : elle écrit le manifeste                                 |

## Placement

`sf ci placement` affiche, pour chaque sorte de travail, la ressource où il tourne et pourquoi :

```text
CI placement (policy: fixed, default placement; recorded in .saasfoundry.json)

  agent tests while coding  local   default: as before the placement existed
  pull-request-ready check  local   default: as before the placement existed (gate: 12 statuses from workflow.localCi.requiredStatuses)
  nightly full suites       github  default: as before the placement existed
  release builds            github  default: as before the placement existed

Resources: github, local (this computer)
Overflow: when this computer is loaded, the work of this computer may run on github (ci.overflow)
```

Les quatre sortes de travail sont `agentTests` (les tests de l'agent pendant qu'il code), `prReady` (la vérification « PR prête »), `nightly` (les suites complètes de nuit) et `release` (les builds de
release). La raison est `policy: fixed on <ressource>` quand vous avez choisi la ressource, `policy: recorded in ci.placement` quand le placement enregistré en diffère,
`default: as before the placement existed` quand personne n'a choisi, et, avec les tickets qui suivent, `constraint: <pourquoi>` quand quelque chose l'a imposé.

**Un projet qui n'enregistre rien tourne comme avant l'existence du placement** : les tests de l'agent et la vérification « PR prête » sur cet ordinateur, les suites de nuit et les builds de release
sur GitHub. `sf update` enregistre ce défaut dans `ci` par une migration numérotée (005, `declare-ci-placement`), `sf new` l'écrit, et un projet que `sf update` n'a pas encore atteint lit le même
défaut. Une valeur de `ci` qui n'est pas valide est signalée avec sa marche à suivre et lue comme le défaut de sa sorte, ce qui garde la vérification « PR prête » sur cet ordinateur ;
`sf workflow validate` signale les mêmes problèmes.

`--json` est versionné (`placementVersion`) et porte la politique, les ressources, chaque sorte avec sa raison, le dépassement et les problèmes.

## Politique

`sf ci policy set fixed <resource>` met chaque sorte de travail sur une seule ressource, quelle que soit la visibilité du dépôt. `<resource>` est `github`, `local` ou le label d'une machine que
`ci.resources.machines` déclare ; toute autre valeur est refusée. `auto`, où le placement suit le dépôt et les machines, arrive avec une version ultérieure et est refusé aussi.

La commande montre le placement obtenu avant d'écrire quoi que ce soit :

```text
Policy: fixed on github (was: fixed, default placement)

  agent tests while coding  local   -> github
  pull-request-ready check  local   -> github
  nightly full suites       github     (unchanged)
  release builds            github     (unchanged)

Writes ci.policy and ci.placement in .saasfoundry.json.
```

Elle n'écrit que si vous avez validé ce placement :

- `--yes` est la validation, et `--dry-run` montre le placement sans rien écrire, même avec `--yes` ;
- devant un terminal, la commande demande (la réponse par défaut est non) ;
- sans terminal et sans `--yes`, elle montre le placement, n'écrit rien et sort avec `2`. Un agent de code vous montre le placement et ne passe `--yes` que sur votre réponse : la demande de permission
  de `--yes` est la seconde validation, et le hook de garde refuse l'exécution réelle à un agent délégué (`--dry-run` reste autorisé) ;
- `--json` ne demande jamais, devant un terminal ou non : sa sortie est l'aperçu, qu'une question retiendrait. Sans `--yes`, il affiche l'aperçu avec `"refused": true`, n'écrit rien et sort avec `2` ;
  `--dry-run --json` se contente de le montrer, et `--yes --json` l'écrit.

L'écriture passe par le même remplacement atomique, qui détecte une modification concurrente, que les autres commandes qui écrivent le manifeste, et garde toute clé hors de `ci.policy` et
`ci.placement`, `ci.overflow` compris. Si `ci` a changé entre l'aperçu et l'écriture, rien n'est écrit (sortie `1`).

## Ressources

`ci.resources` déclare où la CI peut tourner. `github` (les runners du dépôt) et `local` (cet ordinateur, celui qui conduit le ticket) sont toujours des ressources ; leurs clés n'enregistrent que ce
qu'on en sait : le plan du propriétaire du dépôt (`free`, `pro`, `team` ou `enterprise`, facultatif), et rien sur cet ordinateur, puisqu'il diffère selon le développeur dans une équipe. Une machine
que vous prêtez est listée dans `ci.resources.machines` :

```json
"resources": {
  "github": { "plan": "free" },
  "local": {},
  "machines": [
    {
      "label": "mac-mini",
      "platform": "macos",
      "arch": "arm64",
      "trusted": true,
      "commitment": { "maxCores": 4, "maxMemoryGb": 8, "maxDiskGb": 40, "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }], "lowPriority": true }
    }
  ]
}
```

**Le manifeste nomme une machine, il ne la localise ni ne la déverrouille jamais.** Il porte un label, une plateforme, un indicateur de confiance (les secrets peuvent-ils y aller) et ce que le
propriétaire engage, et jamais une adresse, un nom d'hôte, un utilisateur, une clé ou un jeton : comment joindre la machine reste sur votre ordinateur, dans votre configuration SSH ou celle de
l'exécuteur, jamais dans un dépôt que d'autres clonent. Le schéma refuse toute autre clé dans `ci.resources`, où qu'elle se trouve (à côté de `github`, `local` et `machines`, dans `github`, dans
`local`, qui ne porte rien, dans une machine, dans son engagement ou dans l'une de ses fenêtres), et le lecteur en signale une (`sf ci placement`, `sf workflow validate`) par son nom, sans en répéter
la valeur, et lit l'objet sans elle. Tant qu'une clé est signalée, `sf ci policy set` n'écrit rien, pour que la clé ne soit jamais réécrite avec le placement. Un label fait au plus 32 lettres et
chiffres joints par un seul `_` ou `-`, jamais uniquement des chiffres, et n'a pas de point : un nom d'hôte ou une adresse ne peut donc pas en être un ; `github` et `local` sont réservés, quelle que
soit la casse.

`sf ci resources list` affiche les ressources déclarées et ce que chaque machine engage :

```text
CI resources (recorded in .saasfoundry.json)

  github        the repository's own runners (plan not stated)
  local         this computer, whichever one drives the ticket

No machine is lent to the CI.
```

Ajouter, retirer et intégrer une machine arrivent avec des tickets ultérieurs : en attendant, une machine se déclare à la main dans `.saasfoundry.json`, et `sf workflow validate` la vérifie.

## La file des exécutions complètes

Les sections qui suivent, jusqu'à « Limites connues », concernent `sf ci queue`.

## La limite

La limite est `modules.harness.tests.maxConcurrentFullRuns`, un nombre entier de 1 à 16. L'absence signifie 1. Seule `sf ci queue limit` l'écrit : un projet n'a jamais à la lancer pour être couvert,
et un projet déjà existant n'a besoin d'aucune migration.

Une valeur modifiée à la main qui n'est pas valide se lit comme la valeur par défaut ; `sf ci queue status` et `sf workflow validate` le signalent avec la marche à suivre.

La limite se lit dans le manifeste du worktree où la commande s'exécute. La baisser laisse les exécutions en cours tranquilles et ne donne aucun créneau au-dessus ; la monter prend effet au prochain
contrôle.

## Étapes

L'étape ordonne la file. `molten ci run …` et `npm run test:pre-push` sont `local-ci` : la validation locale lourde d'un ticket, qui passe avant les suites. Toute autre commande est `suites`.
`--stage` remplace la déduction. Dans une étape, l'ordre est l'arrivée, puis le jeton.

## Attente

Une exécution qui attend affiche une ligne à chaque changement, sur stderr :

```text
sf ci queue: waiting, 2nd of 3; held by #1438 (local-ci, 12 min)
```

Un agent de code lance la commande en arrière-plan et la surveille ; il continue le travail qui n'a pas besoin d'une suite complète entre-temps. `--wait <minutes>` abandonne après ce nombre de minutes
(180 par défaut) et sort avec `75`.

`--no-wait` ne fait qu'une tentative. Si aucun créneau n'est libre, elle sort avec `75` et garde la place de l'exécution pendant cinq minutes, afin qu'une nouvelle tentative dans ce bail conserve sa
place. C'est pour les hôtes qui ne peuvent pas garder une longue commande en marche.

## Réutilisation d'une exécution verte

Sur une sortie `0`, avec le dépôt propre avant et après l'exécution (les fichiers non suivis comptent : un nouveau spec change ce que Jest lance), la commande ajoute l'exécution à `runs.jsonl` : son
arbre, sa tête, la commande, l'étape et la durée.

Avant de mettre en file, la même commande sur le même arbre propre avec un enregistrement vert rend `0` immédiatement et affiche `reused: green on <sha> (same tree), <date>`. `--no-reuse` force
l'exécution. Une exécution rouge, une autre commande, un autre arbre ou un arbre sale ne sont jamais réutilisés.

`molten ci run` saute déjà les jobs verts sur le même code quand on le lance sans `--force`. La réutilisation du wrapper couvre la solution de repli npm, et l'enregistrement est limité à 64 KiB, les
plus anciens sont retirés en premier.

## Où vit l'état

Sous `<git-common-dir>/saasfoundry/ci-queue/`, le répertoire Git du clone que tous les worktrees partagent et que Git ne suit jamais :

- `slot-<i>.json`, un par créneau, pris par une création exclusive ;
- `wait-<key>.json`, un par exécution en file ;
- `runs.jsonl`, les exécutions vertes.

Rien n'est écrit dans l'arbre, aucun chemin absolu n'est écrit, et les fichiers sont en mode `0600` dans un répertoire `0700`. Le nom de la machine n'est enregistré que pour distinguer les entrées de
cette machine de celles d'une autre machine qui partage le disque.

Une entrée périmée est retirée au prochain examen : un créneau dont le wrapper et l'enfant sont tous deux morts ; sur une autre machine, un créneau sans signe de vie depuis dix minutes. Un fichier
vide ou illisible n'est jamais lu comme libre.

Si le répertoire ne peut pas être écrit (un bac à sable qui interdit les écritures sous `.git`), la commande échoue avec la sortie `1` et indique le chemin. Elle ne se replie jamais sur un autre
répertoire, ce qui casserait la limite en silence.

## Exécutions imbriquées

Le wrapper donne à son enfant la variable d'environnement `SAASFOUNDRY_CI_QUEUE_SLOT`. Un `sf ci queue run` imbriqué qui voit le jeton vivant de son parent s'exécute immédiatement, si bien qu'un
script npm qui appelle la file n'attend pas après lui-même. Ne placez pas le wrapper dans un job de pipeline : un job lancé par MoltenTerm n'hérite pas de la variable, il attendrait donc un créneau
que l'exécution qui l'entoure peut détenir.

## Limites connues

- Une exécution lancée depuis l'interface MoltenTerm n'est pas comptée.
- Un `npm test` du développeur tapé hors du wrapper n'est pas compté.
- Les autres projets de la même machine ne sont pas comptés : la limite est par clone.
- La suite Jest complète du hook de pré-commit ne passe pas par la file : un commit ne doit pas attendre un agent.
- Le respect de la limite repose sur les documents de statut et sur le wrapper : un garde qui refuse une suite complète non mise en file ne fait pas partie de cette version.

## Dépassement distant

Quand `ci.overflow` est défini dans `.saasfoundry.json`, l'exécuteur peut envoyer les jobs de la CI locale ailleurs lorsque cet ordinateur est chargé : vers les runners du dépôt (`"to": "github"`) ou
vers une machine que `ci.resources.machines` déclare (`"to": "mac-mini"`). Une cible qui n'est pas une ressource déclarée est refusée, `local` compris, et `sf ci placement` et `sf workflow validate`
la signalent. C'est documenté dans [le système de workflow](../guide/workflow-system.md) ; la file ne le modifie pas.

## Codes de sortie

| Code | Signification                                                                                                                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `N`  | Le code de sortie propre de la commande, transmis par `queue run`                                                                                                                                                                  |
| `75` | Aucun créneau à temps (`--wait`), ou aucun libre avec `--no-wait` : les occupants sont nommés, et une nouvelle tentative garde la place                                                                                            |
| `2`  | `policy set` a dit non volontairement : une ressource non déclarée, un mode qui n'est pas `fixed`, un bloc `ci` qui n'est pas valide, ou un placement que personne n'a validé (pas de `--yes`, et pas de terminal ou `--json`)     |
| `1`  | La commande ne peut pas servir : pas un checkout Git, pas de `.saasfoundry.json` ou pas du JSON, un répertoire de file non inscriptible, un argument invalide, pas de commande après `--`, ou un bloc `ci` modifié depuis l'aperçu |

`sf ci placement` et `sf ci resources list` sortent avec `0` même quand le bloc a des problèmes : le défaut est lu et les problèmes sont affichés.

## Exemples

```bash
# Où tourne chaque sorte de travail, et pourquoi
sf ci placement
```

```bash
# Voir le placement obtenu en mettant tout sur GitHub, sans rien écrire
sf ci policy set fixed github --dry-run
```

```bash
# L'enregistrer, une fois le placement ci-dessus lu (cet ordinateur est `local`)
sf ci policy set fixed github --yes
```

```bash
# Mettre en file les suites complètes d'un ticket, comme son agent les lance
sf ci queue run --ticket 1330 -- npm test
```

```bash
# Mettre en file la validation locale lourde, qui passe avant les suites
sf ci queue run --ticket 1330 -- molten ci run origin/feature/1330-ci-queue
```

```bash
# Autoriser deux suites complètes à la fois dans ce clone, enregistré dans .saasfoundry.json
sf ci queue limit 2
```

```bash
# Qui occupe les créneaux, et qui attend
sf ci queue status
```
