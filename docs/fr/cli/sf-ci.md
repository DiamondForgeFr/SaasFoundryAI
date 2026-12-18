# sf ci

Garder les suites de tests complètes des agents délégués dans une limite.

Plusieurs agents construisent des tickets en même temps, chacun dans son worktree du même clone. Chacun lance les suites complètes à la fin de son test IA, et deux ou trois suites complètes sur un
même ordinateur se disputent chaque cœur et se ralentissent mutuellement. `sf ci queue` fait attendre les exécutions dans une file : au plus N vont en même temps dans le clone, la validation locale
lourde avant les suites, premier arrivé premier servi dans chaque étape.

## Usage

```bash
sf ci queue run [--ticket <n>] [--stage local-ci|suites] [--wait <minutes>] [--no-wait] [--no-reuse] -- <command...>
sf ci queue status [--json]
sf ci queue limit <n|default>
```

`run` prend la commande et ses arguments après `--`. Elle les lance sans shell : une chaîne comme `npm test && npm run lint` fait deux exécutions, à mettre en file chacune.

## Les trois verbes

| Verbe          | Ce qu'il fait                                                                                                                                                       | Permission pour un agent                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `queue run`    | Attend un créneau, lance la commande, libère le créneau et sort avec le code de la commande                                                                         | Demande : elle lance n'importe quelle commande |
| `queue status` | Affiche la limite et son origine, les occupants, la file dans l'ordre et les dernières exécutions vertes. `--json` donne la même chose sous forme d'objet versionné | Autorisé                                       |
| `queue limit`  | Enregistre N dans `modules.harness.tests.maxConcurrentFullRuns` de `.saasfoundry.json`. `default` retire la clé, ce qui signifie une exécution à la fois            | Demande : elle écrit le manifeste              |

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

Quand `ci.overflow` est défini dans `.saasfoundry.json`, l'exécuteur peut envoyer les jobs de la CI locale vers les runners du dépôt lorsque cet ordinateur est chargé. C'est documenté dans
[le système de workflow](../guide/workflow-system.md) ; la file ne le modifie pas.

## Codes de sortie

| Code | Signification                                                                                                                                 |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `N`  | Le code de sortie propre de la commande, transmis par `queue run`                                                                             |
| `75` | Aucun créneau à temps (`--wait`), ou aucun libre avec `--no-wait` : les occupants sont nommés, et une nouvelle tentative garde la place       |
| `1`  | La file ne peut pas servir : pas un checkout Git, un répertoire de file non inscriptible, un argument invalide, ou pas de commande après `--` |

## Exemples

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
