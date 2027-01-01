# sf ci

Où s'exécute chaque sorte de travail de CI, et les suites de tests complètes des agents délégués gardées dans une limite.

`sf ci placement`, `sf ci policy set` et `sf ci resources list` disent où tourne la CI du projet : les tests de l'agent pendant qu'il code, la vérification « PR prête », les suites complètes de nuit
et les builds de release, chacun sur GitHub, sur cet ordinateur ou sur une machine que vous prêtez. Le choix est le vôtre et il est enregistré dans `.saasfoundry.json` : le changer plus tard ne
demande pas de réécrire des workflows à la main. Quatre contraintes dures le gardent sûr quel que soit votre choix : les PR d'un fork restent sur GitHub, les secrets ne vont que là où ils peuvent
aller, un travail ne tourne que sur une plateforme où il existe, et un Mac ou une machine Windows n'est jamais un runner auto-hébergé, parce que rien n'y tient la machine à ce que vous engagez.
`sf ci generate` écrit ensuite le workflow GitHub à partir de ce placement, de sorte qu'une vérification tourne à un seul endroit et jamais à deux. `sf ci machine` intègre une machine que vous prêtez
: il la lit avec votre consentement, enregistre ce que vous en engagez, la fait rejoindre la CI comme runner auto-hébergé (une machine Linux) ou comme machine qu'un exécuteur pilote, et vérifie que
les limites d'un runner sont en vigueur. Un exécuteur (comme MoltenTerm) lit ce que vous engagez dans [la déclaration que lit un exécuteur](#pour-un-executeur), et `sf ci events` dit ce qu'il a
enregistré quand une machine a franchi un engagement. Voir [Placement](#placement), [Contraintes](#contraintes), [Politique](#politique), [Définitions](#definitions), [Ressources](#ressources),
[Pour un exécuteur](#pour-un-executeur), [Prêter une machine](#preter-une-machine), [Rejoindre la CI](#rejoindre-la-ci), [Vérifier les limites d'un runner](#verifier-les-limites-d-un-runner),
[Rapport d'usage](#rapport-d-usage) et [Événements de l'exécuteur](#evenements-de-l-executeur).

**Avec un agent de code, tout cela se fait par la conversation, dans un terminal ordinaire** : demandez-lui de mettre en place votre CI, et il suit [`sf ci guide`](#le-guide-que-suit-un-agent), qui
nomme chaque commande `sf ci` avec son aperçu, ce que l'agent vous demande, ce que veut dire chaque code de sortie et les endroits où seule votre validation le laisse continuer. Vous allez d'aucun
placement à un placement validé avec une machine, puis à un workflow généré, à un job retenu, au rapport d'usage et au retrait d'une machine. Le guide est livré avec le CLI : tout projet et tout agent
de code reçoivent celui de la version installée, avec ou sans skill. [`sf ci executor`](#un-executeur-est-il-present) dit si un exécuteur avec une interface est sur cet ordinateur, pour que l'agent
puisse vous y renvoyer. Rien n'en dépend.

Plusieurs agents construisent des tickets en même temps, chacun dans son worktree du même clone. Chacun lance les suites complètes à la fin de son test IA, et deux ou trois suites complètes sur un
même ordinateur se disputent chaque cœur et se ralentissent mutuellement. `sf ci queue` fait attendre les exécutions dans une file : au plus N vont en même temps dans le clone, la validation locale
lourde avant les suites, premier arrivé premier servi dans chaque étape.

## Usage

```bash
sf ci guide [step] [--json]
sf ci placement [--json]
sf ci policy set fixed <resource> [--yes] [--dry-run] [--json]
sf ci policy set-needs [kind] [--secrets|--no-secrets] [--platform <platform>] [--github-trusted|--no-github-trusted] [--yes] [--dry-run] [--json]
sf ci generate [--dry-run] [--json]
sf ci resources list [--json]
sf ci machine analyze <label> [--ssh <alias>] [--window <minutes>] [--yes] [--dry-run] [--json]
sf ci machine commit <label> [--from-analysis] [--platform <platform>] [--arch <arch>] [--trusted|--not-trusted] [--max-cores <n>] [--max-memory-gb <n>] [--max-disk-gb <n>] [--window <window>]... [--timezone <zone>] [--low-priority|--no-low-priority] [--max-load-per-core <n>] [--protect <site>]... [--when-busy <wait|next>] [--site-url <site=address>]... [--terms-allow-ci] [--clear <key>]... [--yes] [--dry-run] [--json]
sf ci machine join <label> --as runner|executor [--yes] [--dry-run] [--json]
sf ci machine verify <label> [--ssh <alias>] [--yes] [--dry-run] [--json]
sf ci machine remove <label> [--move <kind=resource>]... [--yes] [--dry-run] [--json]
sf ci report [--month [YYYY-MM]] [--json]
sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]
sf ci executor [--json]
sf ci queue run [--ticket <n>] [--stage local-ci|suites] [--wait <minutes>] [--no-wait] [--no-reuse] -- <command...>
sf ci queue status [--json]
sf ci queue limit <n|default>
```

`run` prend la commande et ses arguments après `--`. Elle les lance sans shell : une chaîne comme `npm test && npm run lint` fait deux exécutions, à mettre en file chacune.

## Les verbes

| Verbe              | Ce qu'il fait                                                                                                                                                                                                                                                                                                            | Permission pour un agent                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `guide`            | Affiche le parcours qu'un agent de code suit par la conversation, en entier ou une étape. Ne lit rien et n'a besoin d'aucun projet. `--json` donne la même chose sous forme d'objet versionné                                                                                                                            | Demande : le harnais n'a pas de règle pour elle                           |
| `policy set-needs` | Enregistre ce dont une sorte de travail a besoin (des secrets, une plateforme) et si GitHub garde les secrets des jobs, dans `ci.needs` et `ci.resources.github.trusted`, une fois que vous l'avez validé                                                                                                                | Demande, et le hook de garde refuse l'exécution réelle à un agent délégué |
| `placement`        | Affiche, pour chaque sorte de travail, la ressource où il tourne et pourquoi, avec la contrainte qui l'a déplacé. `--json` donne la même chose sous forme d'objet versionné                                                                                                                                              | Autorisé                                                                  |
| `policy set`       | Montre le placement qu'une politique donne, contraintes appliquées, et écrit `ci.policy` et `ci.placement` dans `.saasfoundry.json` une fois que vous l'avez validé                                                                                                                                                      | Demande, et le hook de garde refuse l'exécution réelle à un agent         |
| `generate`         | Écrit le workflow GitHub que le placement donne, et met de côté dans un fichier annexe ce que vous avez modifié à la main. `--dry-run` montre le changement sans rien écrire                                                                                                                                             | Demande, et le hook de garde refuse l'exécution réelle à un agent         |
| `resources list`   | Liste GitHub, cet ordinateur et les machines que vous prêtez, avec ce que chacune engage. `--json` donne la même chose sous forme d'objet versionné                                                                                                                                                                      | Autorisé                                                                  |
| `machine analyze`  | Lit une machine que vous prêtez, avec votre consentement, en SSH et avec des commandes en lecture seule, et affiche ce qu'elle a trouvé et un engagement pour commencer. N'enregistre aucun engagement dans `.saasfoundry.json`                                                                                          | Demande, et le hook de garde refuse l'exécution réelle à un agent délégué |
| `machine commit`   | Montre ce que l'enregistrement de l'engagement d'une machine sous son label change, et l'écrit dans `ci.resources.machines` une fois que vous l'avez validé                                                                                                                                                              | Demande, et le hook de garde refuse l'exécution réelle à un agent délégué |
| `machine join`     | Affiche le kit qui enregistre une machine Linux comme runner auto-hébergé et le script de ses limites (ils ne lancent rien et ne voient jamais de jeton), ou dit ce qu'un exécuteur déclare, et enregistre `via` une fois que vous l'avez validé. Un Mac ou une machine Windows rejoint la CI par un exécuteur seulement | Demande, et le hook de garde refuse l'exécution réelle à un agent délégué |
| `machine verify`   | Lit, avec votre consentement, en SSH et en lecture seule, ce que le service d'un runner Linux a vraiment, et dit que les limites de l'engagement sont en vigueur ou la différence exacte                                                                                                                                 | Demande, et le hook de garde refuse l'exécution réelle à un agent délégué |
| `machine remove`   | Montre où tourne chaque sorte de travail avec une machine que vous prêtez et sans elle, nomme les sortes de travail qui n'auraient plus nulle part où tourner, et retire la machine et ce qui la nomme de `ci.resources.machines` une fois que vous l'avez validé. Ne lance rien sur la machine ni sur GitHub            | Demande, et le hook de garde refuse l'exécution réelle à un agent délégué |
| `report`           | Rapporte les heures de CI de chaque machine prêtée sur un mois, d'après le forge, et ce que l'exécuteur a mesuré. `--json` donne la même chose sous forme d'objet versionné                                                                                                                                              | Demande : il lit GitHub                                                   |
| `events`           | Dit ce qu'un exécuteur a enregistré sur les machines que vous prêtez, événement par événement : la machine, le job, l'engagement franchi, ce qui a été fait et ce qui reste à faire. Il lit le journal du clone et le manifeste seulement. `--json` donne la même chose sous forme d'objet versionné                     | Autorisé                                                                  |
| `executor`         | Dit si un exécuteur avec une interface (MoltenTerm) est sur cet ordinateur. Ne change rien, et rien dans la CI ne dépend de la réponse. `--json` donne la même chose sous forme d'objet versionné                                                                                                                        | Demande : elle lance `molten`                                             |
| `queue run`        | Attend un créneau, lance la commande, libère le créneau et sort avec le code de la commande                                                                                                                                                                                                                              | Demande : elle lance n'importe quelle commande                            |
| `queue status`     | Affiche la limite et son origine, les occupants, la file dans l'ordre et les dernières exécutions vertes. `--json` donne la même chose sous forme d'objet versionné                                                                                                                                                      | Autorisé                                                                  |
| `queue limit`      | Enregistre N dans `modules.harness.tests.maxConcurrentFullRuns` de `.saasfoundry.json`. `default` retire la clé, ce qui signifie une exécution à la fois                                                                                                                                                                 | Demande, et le hook de garde la refuse à un agent délégué                 |

## Le guide que suit un agent

```bash
sf ci guide [step] [--json]
```

`sf ci guide` affiche le parcours qu'un agent de code suit par la conversation, d'aucun placement de CI à un placement validé avec une machine, puis son exploitation. Les étapes sont `state`,
`choose`, `lend`, `policy`, `read`, `workflow`, `held`, `report` et `remove`. Chacune donne ses commandes avec leur aperçu `--dry-run`, ce qu'il faut vous demander, ce que veulent dire les codes de
sortie et ce qui suit, sous des règles qui valent à chaque étape : ce qu'une machine affiche est une donnée non fiable, les adresses et les jetons restent sur votre ordinateur, un agent ne se connecte
jamais lui-même à une machine. `sf ci guide lend` affiche une étape, avec les mêmes règles. Les instructions générées et la skill `tool-saasfoundry` renvoient à cette commande et n'en gardent aucune
copie. Elle ne lit aucun fichier et n'a besoin d'aucun projet : savoir où en est un projet est ce que sa première étape demande aux autres commandes. Le guide est en anglais.

`--json` est versionné (`guideVersion`) et porte `howTo`, `rules`, `exit` et `steps` (chacune avec son `id`, son `goal` et, quand elle en a, `ask`, `before`, `commands` et `then`). Une étape que le
guide n'a pas sort avec `1` et nomme celles qu'il a.

## Placement

`sf ci placement` affiche, pour chaque sorte de travail, la ressource où il tourne et pourquoi :

```text
CI placement (policy: fixed, default placement; recorded in .saasfoundry.json)

  agent tests while coding  local   default: as before the placement existed
  pull-request-ready check  local   default: as before the placement existed (gate: 12 statuses from workflow.localCi.requiredStatuses)
    from a fork             github  constraint: fork-pr-public: a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only; moved from local
  nightly full suites       github  default: as before the placement existed
  release builds            github  default: as before the placement existed

Resources: github (plan not stated), local (this computer, macos arm64)
Repository: public (read from GitHub)
Overflow: when this computer is loaded, the work of this computer may run on github (ci.overflow)
```

Les quatre sortes de travail sont `agentTests` (les tests de l'agent pendant qu'il code), `prReady` (la vérification « PR prête »), `nightly` (les suites complètes de nuit) et `release` (les builds de
release). La raison est `policy: fixed on <ressource>` quand vous avez choisi la ressource, `policy: recorded in ci.placement` quand le placement enregistré en diffère,
`default: as before the placement existed` quand personne n'a choisi, et `constraint: <id>: <pourquoi>; moved from <ressource>` quand une [contrainte](#contraintes) a mis la sorte où elle est. Une
sorte qu'aucune ressource ne peut prendre affiche `none` et `unplaced: <pourquoi>`.

La ligne `Needs` (seulement quand une sorte déclare un besoin) et la ligne `Repository` disent ce que les contraintes ont lu : ce dont chaque sorte a besoin, et la visibilité du dépôt, lue sur GitHub
avec `gh`, ou non lue.

**Un projet qui n'enregistre rien tourne comme avant l'existence du placement** : les tests de l'agent et la vérification « PR prête » sur cet ordinateur, les suites de nuit et les builds de release
sur GitHub. `sf update` enregistre ce défaut dans `ci` par une migration numérotée (005, `declare-ci-placement`), `sf new` l'écrit, et un projet que `sf update` n'a pas encore atteint lit le même
défaut. Une valeur de `ci` qui n'est pas valide est signalée avec sa marche à suivre et lue comme le défaut de sa sorte, ce qui garde la vérification « PR prête » sur cet ordinateur ;
`sf workflow validate` signale les mêmes problèmes.

Le `(gate: ...)` à côté de la vérification « PR prête » dit quelle vérification rend une pull request prête là où elle est placée, et c'est celle qu'appliquent `workflow-cli.sh local-ci-gate`,
`ready-pr` et `create-pr` :

| Placée sur                                                        | La porte affichée                                                                                  |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `local`                                                           | `12 statuses from workflow.localCi.requiredStatuses` (ou les jobs Molten, ou le statut de l'agent) |
| Une machine qu'un exécuteur pilote                                | Les mêmes statuts, `published from mac-mini (ci.placement.prReady: mac-mini)`                      |
| `github`                                                          | `the required checks of the base branch on GitHub (ci.placement.prReady: github)`                  |
| Une machine enregistrée comme runner auto-hébergé (`via: runner`) | `the required checks of the base branch on GitHub, run on build-box, a self-hosted runner (...)`   |

Un placement que la porte ne peut pas utiliser montre les statuts locaux et dit pourquoi sur la même ligne. Un placement enregistré qui ne tient plus face aux contraintes de la CI montre
`refused: ...` : la porte refuse tant qu'il n'est pas corrigé. Voir [La porte de la pull request prête](/fr/workflow/github-integration#la-porte-de-la-pull-request-prete) pour ce que lit chaque porte
et ce que nomme un refus. `sf status` et `sf workflow show` affichent la même ligne.

`--json` est versionné (`placementVersion`, sa première clé) et porte la politique, les ressources et `machineViews` (pour chaque machine, ce que donne `sf ci resources list --json` : `via`,
`whenBusy` et `summary`, les valeurs par défaut appliquées), les `needs` (besoins), ce que les contraintes ont lu (`context` : la visibilité et d'où elle vient, la plateforme de cet ordinateur),
chaque sorte avec sa raison (sa `resource` vaut `null` quand aucune ressource ne peut la prendre) et `allowed` (les ressources que les contraintes acceptent pour elle, dans l'ordre de repli : voir
[Pour un exécuteur](#pour-un-executeur)), `forkPullRequests` (où tournent les PR d'un fork, ou `null`, avec son propre `allowed`), le dépassement et les problèmes. C'est ce que lit la porte de la pull
request prête du harnais, plutôt que `ci.placement` dans le manifeste. `allowed` a été ajouté à la version 1 sans la changer : rien de ce qui y était ne change de sens ni de type, et la porte lit
`kinds[].resource` et les problèmes, un champ à la fois. `gate` a été ajouté de la même façon : la porte de la vérification « PR prête » telle que résolue (`resource`, `mode`, et `summary`, la ligne
que le texte affiche à côté de cette sorte), pour qu'une interface ne déduise rien.

## Contraintes

Quatre contraintes dures s'appliquent à toute politique, `fixed` aujourd'hui et `auto` plus tard. Ce sont des vérifications, pas des réécritures : une politique dit où vous voulez le travail, et le
placement montré et écrit est celui où aucune d'elles n'est enfreinte. Chacune est nommée quand elle déplace une sorte, pour que rien ne bouge en silence.

| Contrainte        | Règle                                                                                                                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fork-pr-public`  | Les PR d'un fork d'un dépôt public tournent sur les runners hébergés par GitHub seulement : elles exécutent du code extérieur au projet, donc jamais sur cet ordinateur ni sur une machine prêtée                                                                                                        |
| `secrets-trusted` | Un travail qui a besoin de secrets ne va que sur cet ordinateur, sur une machine avec `"trusted": true`, ou sur GitHub quand `ci.resources.github.trusted` vaut `true`                                                                                                                                   |
| `platform-match`  | Un travail qui nomme une plateforme (et une architecture) ne va que sur une ressource qui l'a : GitHub les héberge toutes, cet ordinateur est celui qui lit le placement, une machine dit la sienne                                                                                                      |
| `runner-limits`   | Un Mac ou une machine Windows enregistré comme runner auto-hébergé (`via: runner`) ne prend aucun travail : rien n'y tient un processus aux cœurs et à la mémoire que son propriétaire engage, il rejoint donc la CI par un exécuteur seulement. Un runner Linux est tenu par les limites de son service |

**La ligne du fork.** Les PR d'un fork ne sont pas une sorte de travail que l'on place : c'est la vérification « PR prête » exécutée sur du code qui n'est pas le vôtre. `sf ci placement` montre où
elles tournent à côté de cette vérification (`from a fork`), déduit de la visibilité du dépôt et jamais enregistré. Il ne montre rien sur un dépôt privé ou interne, et rien quand la vérification
tourne déjà sur GitHub. Quand la visibilité ne peut pas être lue (pas de `gh`, pas de remote, pas d'accès, pas de réponse en dix secondes), le dépôt est traité comme public : la lecture sûre. Le dépôt
interrogé est celui vers lequel le projet pousse, nommé par son remote de push (jamais celui que `gh` choisirait par défaut, qui dans un fork peut être l'amont) ; un remote de push qui n'est pas un
dépôt GitHub ne donne lieu à aucune question.

**`ci.placement.prReady` est l'endroit où tournent les PR propres du projet, et elles seules.** Une PR d'un fork d'un dépôt public tourne toujours sur les runners hébergés par GitHub, quoi qu'il soit
enregistré : la règle est déduite à chaque lecture et jamais écrite dans le manifeste, si bien qu'un script qui aiguille les jobs `pull_request` doit prendre la ligne du fork dans
`sf ci placement --json` (`forkPullRequests`), jamais dans `ci.placement.prReady`. Quand la vérification a besoin de secrets et que GitHub ne les garde pas, la ligne du fork vaut `none` et le
placement le dit par un problème à part, classé sous `ci.placement.forkPullRequests` et non sous `ci.placement.prReady` : ces PR n'ont nulle part où tourner, et c'est `ci.resources.github.trusted` ou
`ci.needs.prReady.secrets` qu'il faut changer. La [porte de la pull request prête](/fr/workflow/github-integration#la-porte-de-la-pull-request-prete) ne refuse que sur les problèmes `state` qui
portent sur `ci.placement.prReady` : celui-ci dépend d'une lecture de la visibilité du dépôt par le réseau, et cette porte ne sert jamais la pull request d'un fork, donc il n'arrête pas celles du
projet.

**Ce dont une sorte a besoin** se déclare dans `ci.needs`, par sorte de travail, et l'absence signifie qu'elle n'a besoin de rien : un projet qui ne déclare rien est donc placé exactement comme avant
:

```json
"needs": {
  "release": { "secrets": true, "platform": "macos", "arch": "arm64" }
}
```

`secrets` vaut `true` quand le travail utilise des secrets (un certificat de signature, une clé), `platform` vaut `linux`, `macos` ou `windows`, et `arch` vaut `x64` ou `arm64`.
`ci.resources.github.trusted` dit que le projet garde les secrets de ses jobs dans les secrets chiffrés de GitHub ; l'absence signifie non, si bien qu'un job qui utilise des secrets ne va sur GitHub
que par un choix que vous avez enregistré. `local` compte toujours comme de confiance pour les secrets : c'est votre propre ordinateur, ce qui dans une équipe veut dire celui qui conduit le ticket. Ce
sont des déclarations sur votre projet que vous seul pouvez faire : [`sf ci policy set-needs`](#enregistrer-les-besoins-d-une-sorte) les enregistre, et `sf workflow validate` les vérifie.

**Où va une sorte quand une contrainte refuse sa ressource.** Une seule recherche, quelles que soient les contraintes : la première ressource qui les satisfait toutes l'emporte. Elle regarde d'abord
où la contrainte qui refuse envoie (GitHub, pour les PR d'un fork), puis les machines que vous avez déclarées, dans l'ordre, puis GitHub. Elle ne choisit jamais cet ordinateur, qui est l'endroit où
vous êtes, pas un lieu où envoyer du travail. Le déplacement dicté par une contrainte ne peut donc jamais en enfreindre une autre. Quand rien ne convient, la sorte n'est pas placée : `none`, avec ce
qu'il faut déclarer.

```text
Policy: fixed on mac-mini (was: fixed, default placement)

  agent tests while coding  local       -> mac-mini
  pull-request-ready check  local       -> mac-mini
    from a fork             github         (constraint: fork-pr-public: a pull request from a fork of a public repository runs code from outside the project, so it runs on GitHub-hosted runners only; moved from mac-mini)
  nightly full suites       github      -> mac-mini
  release builds            mac-studio     (unchanged; constraint: secrets-trusted: this work needs secrets, and mac-mini is not trusted; moved from mac-mini)

Writes ci.policy and ci.placement in .saasfoundry.json.
```

Le manifeste enregistre le placement tel qu'il est résolu, et `sf ci placement` retrouve la contrainte à chaque lecture : il continue donc de la nommer. Une sorte enregistrée qui n'est plus ce que les
contraintes donnent (une machine a cessé d'être de confiance, un besoin a été ajouté) est signalée par un problème à part, montrée là où les contraintes la mettent maintenant, et `sf ci policy set`
l'enregistre de nouveau. Un tel problème décrit l'état du manifeste, il n'arrête donc jamais cette commande ; un problème sur un `ci.needs`, un `ci.resources` ou un `ci.policy` qui n'est pas valide,
si.

**`ci.placement` ne fait foi que tant que `sf ci placement` ne signale aucun problème `state`.** Tant que `sf ci policy set` ne l'a pas enregistré de nouveau, le manifeste garde la ressource avec
laquelle il a été écrit, qu'une contrainte refuse maintenant. Un script qui aiguille du travail lance `sf ci placement --json`, y prend `kinds[].resource` et `forkPullRequests`, et refuse d'aiguiller
quand un problème porte `"kind": "state"` ou qu'une ressource vaut `null`. Lire `.ci.placement` avec `jq` sert à regarder le manifeste, pas à décider.

## Politique

`sf ci policy set fixed <resource>` met chaque sorte de travail sur une seule ressource, quelle que soit la visibilité du dépôt. `<resource>` est `github`, `local` ou le label d'une machine que
`ci.resources.machines` déclare ; toute autre valeur est refusée. `auto`, où le placement suit le dépôt et les machines, arrive avec une version ultérieure et est refusé aussi.

La commande montre le placement obtenu, [contraintes](#contraintes) appliquées, avant d'écrire quoi que ce soit :

```text
Policy: fixed on github (was: fixed, default placement)

  agent tests while coding  local   -> github
  pull-request-ready check  local   -> github
  nightly full suites       github     (unchanged)
  release builds            github     (unchanged)

Writes ci.policy and ci.placement in .saasfoundry.json.
```

Un placement qui ne laisse à une sorte aucune ressource où tourner n'est jamais écrit : la commande montre le placement, dit quelle sorte ne peut pas être placée et pourquoi, nomme ce qu'il faut
déclarer, et sort avec `2`, avec `--yes` comme avec `--dry-run`, puisqu'il n'y a rien qu'elle puisse écrire :

```text
  release builds            none       (unchanged; unplaced: secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); no declared resource is trusted and macos)

sf ci policy set: not written: release builds cannot be placed: secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); no declared resource is trusted and macos.
Declare a trusted macos machine in ci.resources.machines, or set ci.resources.github.trusted to true when the secrets are kept in GitHub, then run it again.
```

Avec `--json`, le même refus affiche l'aperçu avec `"refused": true` et les sortes `unplaced`.

**Elle dit quand rien n'a été demandé.** Une sorte sans besoin enregistré est lue comme n'ayant besoin de rien : une politique peut donc envoyer des builds de release qui signent avec un certificat
sur une machine qui n'est pas de confiance. Quand une sorte passe sur une telle machine et que rien ne dit si elle utilise des secrets, l'aperçu la nomme avec la commande qui l'enregistre (`--json` :
`secretsUnanswered`). Il ne refuse rien : la réponse est la vôtre.

```text
Nothing says whether these kinds need secrets, and they move to a machine not trusted with them. Say it first:
  release builds  -> mac-mini  sf ci policy set-needs release --secrets (or --no-secrets)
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

**Les instructions de l'agent suivent le placement.** Le statut AI testing que lisent les agents tient les étapes de la vérification de pull request prête entre deux marqueurs, et elles disent où la
vérification tourne : sur GitHub, l'agent attend les vérifications du forge et ne lance aucun pipeline local. Une fois le placement enregistré (et quand il l'était déjà), la commande nomme les
documents installés qui ne le disent pas encore :

```text
Recorded in .saasfoundry.json.
The agent instructions follow the placement: run sf agents refresh to update .claude/skills/sf-workflow/statuses/3-ai-testing.md.
```

`sf agents refresh` réécrit les étapes pour le placement enregistré, dans la copie du projet et dans la copie partagée ; `sf agents refresh --scope shared` est l'appel qui met à jour la copie que
l'équipe partage. `--json` donne la liste sous `instructionsStale`, une clé présente seulement quand la liste n'est pas vide. La commande n'en écrit aucun elle-même, et un document qu'elle ne peut pas
examiner ne la fait jamais échouer. Ce que disent les étapes pour chaque placement est sous [la porte de la pull request prête](/fr/workflow/github-integration#la-porte-de-la-pull-request-prete).

### Enregistrer les besoins d'une sorte

```bash
sf ci policy set-needs [kind] [--secrets|--no-secrets] [--platform <platform>] [--github-trusted|--no-github-trusted] [--yes] [--dry-run] [--json]
```

Les [contraintes](#contraintes) lisent ce dont chaque sorte a besoin : enregistrez-le donc **avant** de choisir une politique. `<kind>` est `agentTests`, `prReady`, `nightly` ou `release`. `--secrets`
et `--no-secrets` enregistrent `ci.needs.<kind>.secrets` (les deux sont écrits, pour qu'une question à laquelle vous avez répondu non ne soit pas reposée). `--platform` enregistre
`ci.needs.<kind>.platform` ; `any` la retire, avec son `arch`, et une autre plateforme abandonne l'`arch` enregistrée pour la précédente. `--github-trusted` et `--no-github-trusted` enregistrent
`ci.resources.github.trusted`, et n'ont pas besoin de sorte.

Elle montre le besoin avant et après, et où tourne alors chaque sorte de travail, puis écrit aux conditions de `policy set` : `--yes`, ou un oui à l'invite ; `--dry-run` n'écrit rien ; sans terminal
et sans `--yes`, elle sort avec `2` ; `--json` ne demande jamais. Elle écrit les besoins et la confiance accordée à GitHub et n'enregistre aucun placement : quand le placement enregistré ne tient plus
avec eux, elle le dit, et `sf ci policy set` l'enregistre de nouveau. Le hook de garde refuse l'exécution réelle à un agent délégué (`--dry-run` reste autorisé), et la règle de permission d'un projet
pour `sf ci policy set` la couvre.

`--json` est versionné (`needsVersion`) : `kind`, `need` et `githubTrusted` (`before` et `after`), `placement` et `written`.

## Définitions

`sf ci generate` écrit les définitions de CI que le placement donne. Cette version en génère une : le workflow GitHub du harnais, `.github/workflows/test.yml` (celui de chaque dépôt d'un multirepo).
Il ne porte que la validation que le placement met sur GitHub, de sorte qu'une vérification est à un seul endroit. Un projet sans pile technique n'a pas ce workflow, et la commande le dit.
`.molten/project.json` reste le vôtre : la génération le lit (c'est de là que viennent les statuts que le workflow attend) et ne l'écrit jamais.

Trois des quatre sortes de travail ont quelque chose à exécuter sur GitHub : la vérification « PR prête » (les PR, la merge queue et les pushs sur les branches de travail), les suites complètes de
nuit (la planification hebdomadaire) et les builds de release (les pushs sur la branche principale, sur une branche `rc-*` et sur un tag). Les tests de l'agent pendant qu'il code n'ont pas
d'équivalent sur GitHub. Pour chacune, le workflow fait ce que dit le placement :

| La sorte est placée sur                                           | Le workflow                                                                                                                                                         |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github`, ou rien de choisi                                       | Lance la validation sur des runners hébergés par GitHub, exactement comme avant l'existence du placement (le fichier est octet pour octet celui que `sf new` écrit) |
| Une machine enregistrée comme runner auto-hébergé (`via: runner`) | Lance les jobs lourds sur `self-hosted` et le label de la machine ; la classification tourne toujours sur des runners hébergés par GitHub                           |
| `local`, ou une machine qu'un exécuteur pilote                    | N'en lance rien. Un job nommé `CI / Local statuses` attend les statuts de commit que la CI locale publie sur la tête de la PR (voir plus bas)                       |

**Un projet qui n'a pas choisi continue de valider sur GitHub.** Un placement qui n'enregistre rien, ou seulement le défaut, est rendu comme le workflow l'a toujours été. C'est le choix qui le change
: `sf ci policy set fixed local` transforme la validation de GitHub en attente des statuts locaux, et `sf ci policy set fixed github` rend le workflow par défaut (et la porte cesse de demander des
statuts locaux).

**Qui attend quoi.** Pour une PR placée sur cet ordinateur, le job `CI / Local statuses` attend, jusqu'à 80 minutes, que chaque statut que la porte exige soit un succès sur le commit de tête : ceux de
`workflow.localCi.requiredStatuses`, sinon les statuts `local-<job>` de `.molten/project.json`, sinon `AI testing / Local CI` (les trois mêmes sources que
[la porte « PR prête »](/fr/workflow/github-integration#la-porte-de-la-pull-request-prete)). Un statut en échec ou en erreur le fait échouer aussitôt, et c'est le statut le plus récent d'un contexte
qui compte. Il interroge GitHub toutes les 30 secondes. Une limite de débit (HTTP `429`, ou un `403` qui dit en être une) et une erreur serveur ne sont pas un verdict : il réessaie, après une attente
qui double pour une limite de débit, et une interrogation qui n'obtient jamais de réponse finit en délai dépassé, jamais en vert. Toute autre `4xx` fait échouer le job. Les statuts sont écrits dans le
workflow au moment de la génération : après `sf workflow set-local-ci` ou un changement des jobs Molten, relancez `sf ci generate`. `CI / Validation result`, que `CI / Required gate` attend, échoue
quand un job de validation a tourné pour un travail placé ailleurs (il tournerait deux fois), quand le job des statuts n'a pas tourné pour un travail placé sur cet ordinateur, et quand le lieu du run
n'en est pas un qu'il connaît. Une PR en brouillon reporte la validation comme toujours ; un push sur une branche de travail, ou un run planifié, dont la sorte est placée sur cet ordinateur ne lance
rien sur GitHub, puisqu'il n'y a pas de statut local à attendre sur un commit fusionné ou sur une planification.

**Sur quoi repose la porte.** Avec les vérifications sur cet ordinateur, GitHub ne valide rien de la vérification « PR prête » : il attend des statuts qu'un autre a postés. Quand le seul statut que la
porte exige est `AI testing / Local CI`, celui que l'agent poste lui-même, la porte repose sur un statut que n'importe qui pouvant écrire des statuts de commit sur le dépôt (un collaborateur, un
jeton, un workflow avec `statuses: write`) peut poster, et `sf ci generate` le dit dans un avertissement, dans le rapport et dans les `warnings` de `--json`. Les statuts qu'un pipeline publie
(`sf workflow set-local-ci --from-molten`) sont une meilleure chose à attendre. Elle avertit aussi quand `.molten/project.json` lance des jobs que `workflow.localCi.requiredStatuses` ne liste pas : le
workflow n'attend que les statuts de la liste, ces jobs peuvent donc échouer sur une PR pendant que GitHub reste vert.

**Ce qui ne quitte jamais les runners hébergés par GitHub.** La classification, la merge queue (un commit qui n'existe que là, et qui peut porter le code d'un fork), un run manuel
(`workflow_dispatch`, qui est aussi la façon dont `gh workflow run` valide une tête) et toute PR qui n'est pas **positivement** une branche de ce dépôt : le workflow lit
`github.event.pull_request.head.repo.fork` et le nom complet du dépôt de tête, et un fork, un fork dont le dépôt a été supprimé et une PR qui ne nomme aucune origine tournent tous sur des runners
hébergés par GitHub, quoi que dise `ci.placement.prReady`. Cette condition est une ceinture de sécurité, pas un mur : une PR exécute la copie du workflow qu'elle porte, un fork peut donc modifier
`runs-on` lui-même. C'est pourquoi un runner auto-hébergé appartient à un dépôt privé : `sf ci generate` n'en écrit un que lorsque GitHub dit que le dépôt est privé ou interne. Elle refuse (code `2`)
tant que GitHub dit que le dépôt est public, et tant que la visibilité n'a pas pu être lue (pas de remote de push GitHub, `gh` non connecté) : une visibilité non lue est traitée comme publique, comme
le font les contraintes, la vérification échoue donc du côté sûr. `sf update` rend à la place le workflow par défaut, sur des runners hébergés par GitHub, et dit pourquoi avant de proposer d'appliquer
la mise à jour. Un runner est une machine Linux (un Mac ou une machine Windows rejoint la CI par un exécuteur, voir [Rejoindre la CI](#rejoindre-la-ci)), et il a besoin de Docker pour le conteneur de
service PostgreSQL du job de cycle de vie, avec les autres [outils dont les jobs ont besoin](#ce-qu-un-runner-prete-doit-avoir) : le rapport le dit.

### L'engagement d'une machine prêtée

Une machine enregistrée comme runner auto-hébergé qui enregistre un engagement que le workflow peut vérifier (une fenêtre, une charge par cœur ou une limite de disque, voir
[Enregistrer ce que vous prêtez](#enregistrer-ce-que-vous-pretez)) reçoit un job nommé `CI / Commitment gate`. Il tourne sur la machine prêtée, après la classification, et `CI / Impact validation` et
`CI / Lifecycle validation` l'attendent : **aucun job lourd ne démarre sur la machine avant qu'elle ait dit oui.** Ce qu'il lit est ce que la machine a elle-même :

| Code                | Ce qu'il lit sur la machine                                                                                                                                                                                                   | Il refuse quand                                                            |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `COMMITMENT_WINDOW` | L'horloge de la machine, ou le fuseau horaire que l'engagement enregistre (`--timezone`) s'il y en a un. Une fenêtre appartient au jour où elle s'ouvre : `mon-fri 20:00-07:00` couvre le vendredi soir jusqu'au samedi 07:00 | L'heure est dans aucune fenêtre (`from` est dedans, `to` n'y est pas)      |
| `COMMITMENT_LOAD`   | La charge moyenne de la dernière minute, divisée par le nombre de cœurs logiques                                                                                                                                              | Elle dépasse `maxLoadPerCore`                                              |
| `COMMITMENT_DISK`   | La taille du dossier de travail du runner (`du -sk` du dossier qui contient le répertoire de travail du job), pas celle de tout le disque                                                                                     | Il contient déjà `maxDiskGb` gigaoctets. Une taille illisible est un échec |

Quand plusieurs refusent, le code est le premier du tableau et le résumé les nomme tous. Le job ne dit jamais une adresse, un compte ni un chemin de la machine. Une machine qui plafonne seulement ses
cœurs ou sa mémoire, ou n'enregistre qu'une priorité, n'a rien à vérifier avant un job : le job est sauté, et les jobs lourds tournent. Il en va de même des sortes qui ne sont pas sur une machine
prêtée (runners hébergés par GitHub, cet ordinateur, une machine qu'un exécuteur pilote), d'une PR depuis un fork, de la merge queue et d'un run manuel, qui tournent tous sur des runners hébergés par
GitHub : **une porte qu'on n'a pas demandée ne retient jamais un job**, et le rendu d'un projet sans tel engagement est celui qu'il avait avant.

**Les outils de la machine sont vérifiés avant qu'un job en ait besoin.** Sur un runner auto-hébergé, la première étape du job d'engagement, et une étape de `CI / Lifecycle validation` avant son
checkout, vérifient ce qu'[un runner prêté doit avoir](#ce-qu-un-runner-prete-doit-avoir) et qu'une commande shell peut dire : Docker répond à l'utilisateur du runner et, dans un projet `api` ou
`monorepo`, `psql` est là. L'étape échoue aussitôt, en nommant ce qui manque et comment l'installer ; un runner hébergé par GitHub la saute, et le workflow d'un projet dont aucune sorte de travail
n'est sur un runner ne la contient pas. Sans elle, un `psql` absent ne dit que `Database initialization failed`. Un Docker absent fait échouer `CI / Lifecycle validation` à `Set up job`, avant toute
étape, puisque le job démarre un conteneur de service PostgreSQL : seul le job d'engagement, quand il tourne, peut le nommer d'abord.

**La fenêtre est relue au démarrage de chaque job lourd.** `CI / Impact validation` et `CI / Lifecycle validation` commencent par les mêmes étapes que le job d'engagement, avant leur checkout, de
sorte que rien du dépôt n'a été récupéré quand la machine dit non. Le modèle de workflow écrit ces étapes une seule fois et le générateur les colle (une copie qui pourrait diverger est une copie qu'on
ne fait pas), et les specs vérifient les octets. Sans cela, deux runs démarreraient hors de la fenêtre : **Re-run failed jobs** après un vrai échec des tests garde le job d'engagement tel qu'il était
(il a réussi, il ne tourne donc pas de nouveau), et un job qui a attendu derrière un autre sur un seul runner démarre quand la machine est libre, ce qui peut être après la fermeture de la fenêtre. Un
job lourd ne relit que **la fenêtre** : la charge et le disque qu'il mesurerait sont en grande partie le travail de la CI elle-même (la charge sur une minute du job qui vient de tourner, le dossier
qu'il a récupéré), et la machine refuserait la CI pour ce que la CI a fait. Un refus à cet endroit est un refus comme l'autre : le job échoue à sa première étape avec le code, le verdict le nomme, et
`CI / Commitment` est publié en `action_required`, jamais rapporté comme un échec des tests. Un fuseau horaire que le Node.js de la machine ne connaît pas est un échec et non un refus : le job échoue
avec un message qui nomme le fuseau et dit d'en enregistrer un que la machine connaît (`sf ci machine commit <label> --timezone <nom IANA>`) ou de mettre à jour les données de fuseaux horaires de la
machine, et aucune vérification `CI / Commitment` n'est publiée.

**Un refus est une action requise, et ne se lit jamais comme un succès.** Quand la machine refuse, le job `CI / Commitment gate` échoue avec le code, les jobs lourds sont sautés,
`CI / Validation result` échoue et `CI / Required gate`, la seule vérification que la protection de branche exige, aussi : la PR reste bloquée. À côté, le workflow publie une vérification nommée
`CI / Commitment`, dont la conclusion est `action_required` : son titre dit quelle machine est concernée, son résumé dit la raison (la fenêtre et sa prochaine ouverture, la charge, le disque) et quoi
faire (relancer les jobs en échec quand la machine autorise le run, depuis la page du run, **Re-run failed jobs**, ou `gh run rerun <id du run> --failed`), et le résumé renvoie vers la page du run. Le
lien de la vérification elle-même ne le fait pas : GitHub lui donne la page de la vérification, qui ne dit pas de quel run il s'agit (voir les champs plus bas). Un job ne peut pas se terminer en
`action_required` : les jobs GitHub se terminent en `success`, `failure`, `cancelled` ou `skipped`. Un check run créé par l'API le peut, et `CI / Validation result` le publie donc avec le jeton du
run. C'est le seul job du workflow qui détient `checks: write`, et le job d'engagement ne détient aucune permission. Un relancement dans l'engagement transforme la vérification en succès, de sorte
qu'un refus ne reste pas sur un commit validé depuis, et une porte qui a planté au lieu de refuser ne publie rien. Un jeton qui ne peut pas écrire une vérification n'en publie aucune, quelle qu'en
soit la raison, et le verdict le dit dans son annotation. Une PR depuis un fork n'est pas ce cas : elle tourne sur des runners hébergés par GitHub, où aucun engagement n'est vérifié et aucune
vérification n'est publiée.

**Pourquoi la porte reste rouge.** `CI / Required gate` est un job, il ne peut donc pas se terminer en `action_required` non plus : il échoue, et son message nomme l'engagement comme cause au lieu
d'un échec banal de la validation. C'est voulu : « Successful check statuses are `success`, `skipped`, and `neutral` »
([Troubleshooting required status checks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/collaborating-on-repositories-with-code-quality-features/troubleshooting-required-status-checks),
en anglais), et un job sauté par une condition y est rapporté « Success » : une porte verte, sautée ou neutre laisserait passer la PR. La vérification `CI / Commitment` n'est pas une vérification
exigée et ne doit pas le devenir : elle n'existe que quand la machine refuse, et une vérification exigée que rien ne rapporte affiche « Waiting for status to be reported ». Elle rapporte le refus ; la
porte bloque la fusion. Les pages de GitHub n'en disent pas plus sur une vérification exigée qui se termine en `action_required` que les statuts qui passent : c'est pourquoi la porte est un échec et
que la vérification n'est pas ce qui protège la branche. Un vrai échec des tests reste un échec, sans vérification `CI / Commitment`.

La vérification est un check run créé par l'API : ses champs sont `name`, `head_sha` (le commit de tête de la PR), `status: completed`, `conclusion: action_required`, `external_id` (l'id du run) et
`output.title` et `output.summary`. Le workflow n'envoie pas de `details_url` : GitHub remplace celui d'un check run créé avec le jeton d'un run par la page de la vérification elle-même
(`<serveur>/<propriétaire>/<dépôt>/runs/<id de la vérification>`, app `github-actions`), ce qui a été mesuré sur une vraie PR et n'est pas documenté. Cette page ne dit pas de quel run il s'agit : le
run est dans `external_id`, ce que lit un outil, et dans le résumé, qui renvoie vers la page du run (`<serveur>/<propriétaire>/<dépôt>/actions/runs/<id du run>`) et donne
`gh run rerun <id du run> --failed`. GitHub documente `action_required` parmi les conclusions d'un check run ([Check runs](https://docs.github.com/en/rest/checks/runs)) ; la permission est
`checks: write`, qui « permits an action to create a check run » ([Workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)), et le workflow ne l'accorde
qu'à un job. Une permission qu'un job liste remplace le défaut du workflow pour lui : ses autres permissions sont `none`, et il n'en a pas besoin de plus.

**Relancer.** « Re-run failed jobs » relance les jobs en échec et les jobs qui en dépendent, et garde ce qui a réussi
([Re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) : « Jobs that aren't included keep their outputs from the previous attempt
»). C'est pourquoi un refus fait échouer `CI / Commitment gate` au lieu de se terminer en succès avec une sortie « refusé » : un job réussi ne serait pas relancé, et le relancement relirait l'ancien
refus, même dans la fenêtre. En échec, il est relancé avec les jobs lourds qu'il a retenus et le verdict ; la classification reste.

**Ce dont `sf ci generate` avertit, et ce qu'elle ne change pas.** Un avertissement n'est jamais un refus, et rien n'est réécrit :

- **Un job lourd qui est lui-même une vérification exigée.** Un job que l'engagement retient est sauté, ce que GitHub compte comme un succès : une branche qui exige `CI / Impact validation` ou
  `CI / Lifecycle validation` laisse passer une PR jamais validée, et une branche qui exige `CI / Commitment` bloque toute PR qui n'a pas été refusée. La commande lit les vérifications exigées de la
  branche de travail et de la branche principale sur GitHub (rulesets et protection de branche) et dit laquelle retirer : n'exigez que `CI / Required gate`. Quand GitHub ne peut pas être interrogé,
  elle le dit.
- **Une planification de nuit hors des fenêtres.** Les suites complètes de nuit tournent sur une planification écrite dans le workflow (`0 3 * * 1`, lundi 03:00 UTC). Quand la machine de nuit
  enregistre des fenêtres et un fuseau horaire, et que cette heure est hors de toutes les fenêtres (changements d'heure compris), la commande le dit, et dit quelle commande change une fenêtre. Elle ne
  déplace rien : la planification est la vôtre. Sans fuseau horaire enregistré, l'horloge de la machine est inconnue de la commande, et elle ne vérifie rien.
- **Les conteneurs.** Le conteneur de service PostgreSQL du job de cycle de vie reçoit `--cpus` et `--memory` à la **moitié** des plafonds de la machine, quand sa sorte est sur un runner Linux qui les
  plafonne. Tout autre conteneur qu'un job démarre (`docker run`, `docker compose`, une action de conteneur) tourne sous le démon Docker, hors du cgroup du service du runner, et la commande l'avertit.
  Les plafonds d'un runner sont tenus par les limites de son service, pas par le workflow ([Rejoindre la CI](#rejoindre-la-ci)), et une machine dont rien ne peut tenir les plafonds (un Mac, une
  machine Windows) n'est pas un runner.

`sf update` rend le même workflow à partir du placement, et montre les avertissements sur la planification et les conteneurs, mais pas celui sur les vérifications exigées : il ne demande pas à GitHub
les vérifications exigées de vos branches. Lancez `sf ci generate` pour obtenir cet avertissement.

**Ce qu'elle ne fait pas.** La vérification a lieu au démarrage d'un job : une fenêtre décide si un run ou un job peut démarrer, pas combien de temps il peut durer, et un job commencé à 06:59 finit
quand il finit. La charge et le disque sont lus une fois, par le job d'engagement au démarrage du run (et de nouveau seulement quand ce job lui-même tourne de nouveau, ce qu'il fait après un refus) :
un relancement des jobs en échec après un échec des tests ne les mesure pas de nouveau, et un job lourd ne relit que la fenêtre. La lecture du disque porte sur le dossier de travail du runner, et la
charge est un nombre de la dernière minute. Le conteneur de service du job de cycle de vie est démarré par GitHub à la mise en place du job, avant sa première étape : un refus à cette étape le démarre
donc quand même, quelques secondes. Le fichier de workflow est du **code de PR** : une PR modifie le workflow qu'elle exécute, cette vérification tient donc un run honnête dans les heures qu'une
machine prête, et n'arrête pas quelqu'un qui peut modifier `.github/workflows/` : protégez ce dossier par des propriétaires de code (voir
[Politique GitHub Actions](/fr/guide/impact-aware-validation#politique-github-actions)) et réservez une machine prêtée à un dépôt privé. Et un conteneur échappe au cgroup du runner : les plafonds
tiennent le conteneur PostgreSQL, rien d'autre. Les plafonds sur la machine elle-même sont appliqués par les limites du service du runner, que vous mettez en place et que `sf ci machine verify` lit
([Rejoindre la CI](#rejoindre-la-ci), [Vérifier les limites d'un runner](#verifier-les-limites-d-un-runner)), et non par le workflow.

### Ce que la génération refuse, et ce qu'elle écrit

**Elle refuse, et n'écrit rien, tant que le placement n'est pas valide.** La génération lit le placement comme le fait `sf ci placement --json` et s'arrête (code `2`, avec ce qui l'arrête et comment
le corriger) tant que cette lecture signale une valeur invalide, une clé que le manifeste ne porte jamais, ou un problème `state` (un placement enregistré qu'une contrainte refuse maintenant, une
sorte qu'aucune ressource ne peut prendre). Elle revérifie aussi chaque lieu contre les contraintes, de sorte qu'une sorte qui a besoin de secrets n'est jamais écrite sur une ressource que les
contraintes refusent, quoi que dise le manifeste (une sorte pour laquelle personne n'a choisi de lieu n'est pas vérifiée : elle reste sur des runners hébergés par GitHub, où le workflow l'a toujours
lancée, et n'utilise aucun secret du projet), et elle refuse une CI locale dont les statuts ne peuvent pas être lus, ou qui n'en déclare aucun. Un refus ne change rien : elle dit donc aussi si le
fichier de workflow en place envoie encore du travail vers un runner auto-hébergé (`.github/workflows/test.yml still sends work to a lent machine ...`, ou `... sends no work to a lent machine.`), et
`--json` le porte sous `workflows` : `[{ "path": ".github/workflows/test.yml", "lentMachine": true }]`.

**Elle n'écrase jamais ce que vous avez modifié.** Un workflow qui diffère de celui que le harnais a enregistré (`fileHashes`), ou que le manifeste n'a jamais suivi, est laissé tel quel : la version
que le placement rend va dans `.github/workflows/test.yml.saasfoundry.new`, et le rapport la nomme. Un fichier absent n'est pas recréé (`sf update` le restaure), et un fichier qui résout hors du
projet est laissé. Il en va de même d'un workflow dont le fichier annexe est déjà là sous forme de lien symbolique : la nouvelle version n'est jamais écrite à travers un lien, et le rapport dit que le
fichier est laissé tant que vous ne l'avez pas retiré. Ce qui est écrit sur place devient la base de `sf update`, qui rend le même workflow à partir du placement (la visibilité demandée comme
`sf ci generate` la demande) : un projet qui a choisi un lieu ne se voit pas reproposer le défaut, ni un plan que `sf ci generate` refuserait. `sf update` revient au workflow par défaut, jamais à une
machine prêtée, quand le placement ne peut pas devenir un workflow, et il montre les avertissements du plan, ou pourquoi il est revenu en arrière, avant de demander
`Apply these template updates now?`.

`sf ci policy set` dit, une fois la politique écrite, si le workflow ne correspond plus à celle-ci (`The CI definitions follow the placement: run sf ci generate ...`), et `--json` porte
`"definitions": "outdated"`, `"current"`, `"refused"` ou `"none"`. Elle n'écrit aucun workflow elle-même : générer est une seconde étape, visible. `sf workflow set-local-ci` le dit aussi, quand le
placement met du travail ailleurs que sur des runners hébergés par GitHub et que le workflow n'attend plus les statuts qu'il vient d'enregistrer.

Un agent délégué ne lance jamais `sf ci generate` pour de bon : le hook de garde le refuse, comme il refuse `sf ci policy set`, parce que le workflow décide de ce qui tourne sur des runners hébergés
par GitHub et sur une machine prêtée. `sf ci generate --dry-run` et `--help` restent autorisés, c'est ainsi qu'un agent sait ce que la commande ferait.

Après `sf ci policy set fixed local --yes`, elle affiche ceci, puis un avertissement sur ce que GitHub ne valide plus (la sortie reste en anglais) :

```text
CI definitions, from the placement (what the GitHub workflow runs):
  pull-request-ready check  this computer (not in the workflow)
  nightly full suites       this computer (not in the workflow)
  release builds            this computer (not in the workflow)
GitHub waits for these commit statuses on the pull request: AI testing / Local CI

.github/workflows/test.yml: written
```

## Ressources

`ci.resources` déclare où la CI peut tourner. `github` (les runners du dépôt) et `local` (cet ordinateur, celui qui conduit le ticket) sont toujours des ressources ; leurs clés n'enregistrent que ce
qu'on en sait : le plan du propriétaire du dépôt (`free`, `pro`, `team` ou `enterprise`, facultatif), si le projet garde ses secrets dans GitHub (`trusted`, facultatif, voir
[Contraintes](#contraintes)), et rien sur cet ordinateur, puisqu'il diffère selon le développeur dans une équipe. Une machine que vous prêtez est listée dans `ci.resources.machines` :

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
      "commitment": {
        "maxCores": 4,
        "maxMemoryGb": 8,
        "maxDiskGb": 40,
        "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }],
        "timezone": "Europe/Paris",
        "lowPriority": true,
        "maxLoadPerCore": 0.7,
        "protect": [{ "label": "blog", "maxResponseMs": 800 }],
        "whenBusy": "wait"
      },
      "via": "executor"
    }
  ]
}
```

`via` dit comment la machine est pilotée, et il est facultatif : `executor` (par défaut) quand un exécuteur comme MoltenTerm la pilote en SSH et publie les statuts `local-<job>` des jobs qui y ont
tourné, `runner` quand elle est enregistrée comme runner auto-hébergé du dépôt, dont les verdicts sont les vérifications propres au forge. La porte « prête pour la revue » lit la première comme des
statuts locaux et la seconde comme les vérifications obligatoires de GitHub. Un `via` qui n'est ni l'un ni l'autre écarte la machine, et l'ajouter ne demande aucune migration.

**L'engagement** est ce que le propriétaire prête. Chaque clé est facultative, et une clé absente veut dire aucune limite de cette sorte : `maxCores`, `maxMemoryGb` et `maxDiskGb` (les plafonds),
`windows` (quand la CI peut tourner), `timezone`, `lowPriority`, `maxLoadPerCore`, `protect` et `whenBusy`. Une valeur qui ne tient pas écarte la machine entière, comme un plafond qui ne tient pas :
une machine n'est jamais utilisée au-delà de ce que son propriétaire engage.

- **Une fenêtre appartient au jour où elle s'ouvre.** `{ "days": ["fri"], "from": "20:00", "to": "07:00" }` couvre le vendredi à partir de 20:00 et le samedi jusqu'à 07:00 : le samedi à 03:00 est
  dedans, le vendredi à 03:00 et le samedi à 20:30 n'y sont pas, puisque le samedi n'ouvre rien. `from` est dans la fenêtre et `to` n'y est pas. Une fenêtre dont `to` précède `from` passe minuit, et
  celle dont `from` égale `to` est refusée, car on ne sait pas si elle dit aucun temps ou la journée entière. C'est ainsi que `sf ci` lit les fenêtres, et ainsi que doit le faire un exécuteur qui les
  respecte.
- **`timezone`** est le nom IANA dans lequel les fenêtres sont écrites (`Europe/Paris`, `UTC`) : au plus 64 caractères, orthographié comme la zone l'est. Absent, les fenêtres suivent l'horloge de la
  machine elle-même. Le schéma tient la forme du nom et la CLI vérifie que la zone existe : un nom qui n'en est pas un écarte la machine. Un fuseau horaire dit à un dépôt public à peu près où se
  trouve la machine : laissez-le de côté quand cela compte.
- **`maxLoadPerCore`** est un nombre supérieur à 0 et d'au plus 16 : la charge moyenne sur une minute divisée par le nombre de cœurs logiques, au-delà de laquelle aucun job ne démarre. Absent, la
  charge n'arrête aucun job.
- **`protect`** liste les sites que la machine sert aussi et que la CI ne doit pas ralentir, chacun un `label` et un `maxResponseMs`, comme dans `{ "label": "blog", "maxResponseMs": 800 }` : un label
  de la forme d'un label de machine (sans point, jamais uniquement des chiffres, aucun en double quelle que soit la casse) et un temps de réponse de 50 à 60000 millisecondes. L'URL ou le nom d'hôte
  d'un site mène à la machine : il n'entre donc jamais dans le manifeste, il reste sur votre ordinateur, dans la configuration locale du clone, indexé par le même label.
- **`whenBusy`** (`sf ci machine commit <label> --when-busy wait|next`) dit ce qu'un exécuteur fait d'un job quand cette machine dépasse un engagement : `wait` (par défaut quand la clé est absente)
  laisse le job dans la file de cette machine, et `next` l'envoie à la ressource suivante que `kinds[].allowed` de `sf ci placement --json` liste pour sa sorte, et à aucune hors de cette liste (voir
  [Pour un exécuteur](#pour-un-executeur)). **Seul un exécuteur la lit** : GitHub met en file les jobs d'une machine enregistrée comme runner auto-hébergé et aucun exécuteur ne les replanifie, si bien
  que la clé y est signalée par un problème de genre `state` qui ne bloque jamais rien (« elle est ignorée »), que `sf ci machine commit` refuse `--when-busy` pour une telle machine (sortie `1`), et
  que le texte de `sf ci resources list` ne l'affiche pas (le JSON donne la clé telle qu'elle est enregistrée).

Ces clés sont facultatives avec une valeur par défaut égale à ce qui tenait avant elles : un manifeste qui n'en porte aucune se lit et s'affiche exactement comme avant, et les ajouter ne demande
aucune migration. Un lecteur qui ne les liste pas encore les signale par leur nom, comme toute clé qu'il ne connaît pas.

**Le manifeste nomme une machine, il ne la localise ni ne la déverrouille jamais.** Il porte un label, une plateforme, un indicateur de confiance (les secrets peuvent-ils y aller) et ce que le
propriétaire engage, et jamais une adresse, un nom d'hôte, un utilisateur, une clé ou un jeton : comment joindre la machine reste sur votre ordinateur, dans votre configuration SSH ou celle de
l'exécuteur, jamais dans un dépôt que d'autres clonent. Le schéma refuse toute autre clé dans le bloc `ci`, où qu'elle se trouve (dans `ci` lui-même à côté de `resources`, `needs`, `policy`,
`placement` et `overflow`, dans `ci.policy`, dans `ci.overflow`, dans un besoin, à côté de `github`, `local` et `machines`, dans `github`, dans `local`, qui ne porte rien, dans une machine, dans son
engagement, dans l'une de ses fenêtres ou dans l'un de ses sites protégés), et le lecteur en signale une (`sf ci placement`, `sf workflow validate`) par son nom, sans en répéter la valeur, et lit
l'objet sans elle. Tant qu'une clé est signalée, `sf ci policy set` n'écrit rien (sortie `2`), pour que la clé ne soit jamais réécrite avec le placement. Un label fait au plus 32 lettres et chiffres
joints par un seul `_` ou `-`, jamais uniquement des chiffres, et n'a pas de point : un nom d'hôte ou une adresse ne peut donc pas en être un ; `github` et `local` sont réservés, quelle que soit la
casse.

`sf ci resources list` affiche les ressources déclarées et ce que chaque machine engage :

```text
CI resources (recorded in .saasfoundry.json)

  github        the repository's own runners (plan not stated)
  local         this computer, whichever one drives the ticket

No machine is lent to the CI.
```

`--json` est versionné (`resourcesVersion`). `machines` est ce que le manifeste enregistre, et `machineViews` dit pour chacune comment elle est pilotée (`via`, le défaut appliqué), ce qu'un exécuteur
fait d'un job quand elle dépasse un engagement (`whenBusy`, `null` pour un runner, que GitHub met en file) et `summary`, la ligne que le texte affiche, pour qu'une interface ne déduise rien.

[`sf ci machine analyze` et `sf ci machine commit`](#preter-une-machine) ajoutent une machine à cette liste une fois que vous l'avez lue et que vous avez validé ce qui est enregistré, et
[`sf ci machine remove`](#retirer-une-machine) en retire une, avec ce qui la nomme, après avoir montré où tourne chaque sorte de travail sans elle. La connexion d'un coéquipier à une machine déjà
enregistrée n'a pas encore de commande.

## Pour un exécuteur

Un exécuteur est un programme qui pilote en SSH les machines que vous prêtez et qui tient ce que vous leur engagez : MoltenTerm en est un. Cette section est le contrat entre la CLI et un tel
programme, pour que rien de ce qui concerne un engagement ne vive seulement dans la tête de quelqu'un. **SaaSFoundryAI ne lance jamais d'exécuteur, n'écrit jamais son journal et ne contacte jamais une
machine pour lui** : il déclare ce que vous engagez, et relit ce que l'exécuteur dit avoir fait.

**La déclaration.** Un exécuteur la lit dans `sf ci resources list --json` (la liste `machines` ; `.saasfoundry.json` porte la même sous `ci.resources.machines`), et nulle part ailleurs. Une machine
qui prend tous les engagements qu'un engagement peut porter se lit ainsi :

```json
{
  "label": "mac-mini",
  "platform": "macos",
  "arch": "arm64",
  "trusted": true,
  "commitment": {
    "maxCores": 4,
    "maxMemoryGb": 8,
    "maxDiskGb": 40,
    "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri"], "from": "20:00", "to": "07:00" }],
    "timezone": "Europe/Paris",
    "lowPriority": true,
    "maxLoadPerCore": 0.7,
    "protect": [{ "label": "blog", "maxResponseMs": 800 }],
    "whenBusy": "next"
  },
  "via": "executor"
}
```

Toute clé sauf `label`, `platform` et `trusted` est facultative, et une clé absente veut dire aucune limite de cette sorte. `resourcesVersion` et `placementVersion` restent à `1` : une clé est
ajoutée, aucune ne change de sens.

| Clé                                    | Ce que l'exécuteur en fait                                                                                                                                                                                                               |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maxCores`, `maxMemoryGb`, `maxDiskGb` | Ne laisse jamais la CI utiliser plus de la machine que cela, et suspend le job qui le ferait                                                                                                                                             |
| `windows`, `timezone`                  | Ne démarre un job que dans une fenêtre, lue dans la zone (l'horloge de la machine quand il n'y en a pas). Une fenêtre appartient au jour où elle s'ouvre, comme le dit [Ressources](#ressources) ; `from` est dedans et `to` n'y est pas |
| `lowPriority`                          | Lance les jobs à basse priorité                                                                                                                                                                                                          |
| `maxLoadPerCore`                       | Ne démarre aucun job tant que la charge moyenne sur une minute par cœur logique est au-dessus                                                                                                                                            |
| `protect`                              | Surveille chaque site, par son label (l'adresse d'un site reste dans la configuration propre de l'exécuteur : le manifeste ne la porte jamais), et suspend le job quand un site est plus lent que son `maxResponseMs`                    |
| `trusted`                              | N'envoie à la machine les jobs qui utilisent des secrets (certificats de signature, clés) que si elle vaut `true`                                                                                                                        |
| `via`                                  | Un exécuteur pilote une machine dont `via` vaut `executor` ou est absent. Une machine enregistrée comme `runner` est mise en file par GitHub : l'exécuteur n'y touche pas                                                                |
| `whenBusy`                             | `wait` (par défaut quand la clé est absente) ou `next`, ci-dessous                                                                                                                                                                       |

**Quand la machine est occupée.** Une machine est occupée quand l'exécuteur ne peut pas y démarrer un job maintenant : une fenêtre fermée, une charge au-dessus de sa limite, un plafond atteint, un
site protégé ralenti.

- `wait` garde le job dans la file de cette machine, et il démarre quand elle le permet. C'est ce que fait un exécuteur pour une machine qui ne dit rien.
- `next` envoie le job à la **ressource suivante que `kinds[].allowed` de `sf ci placement --json` liste pour sa sorte** : la première entrée après cette machine que l'exécuteur pilote (une machine
  dont `via` vaut `executor` ou est absent, ou `github`) et qui n'est pas elle-même occupée. Il ne va à aucune ressource hors de cette liste, jamais sur cet ordinateur, et jamais en remontant la liste
  ; quand la machine est la dernière de la liste ou que rien après elle n'est libre, le job attend comme pour `wait`. Quel que soit le choix, l'exécuteur l'enregistre dans le journal : un job qu'il a
  envoyé ailleurs est un événement `rescheduled`.

`kinds[].allowed` est ce que les contraintes dures acceptent pour une sorte, dans l'ordre de repli : les machines dans l'ordre de `ci.resources.machines`, puis `github`, chacune seulement quand aucune
contrainte ne la refuse pour cette sorte (une sorte qui a besoin de secrets laisse de côté les machines qui ne sont pas de confiance, une sorte liée à une plateforme laisse de côté les machines d'une
autre, et ainsi de suite), et **jamais `local`** : rien ne déplace du travail vers l'ordinateur sur lequel travaillent les agents. Une sorte qu'aucune ressource ne peut prendre a une liste vide. Elle
liste ce qui est accepté, et non où la sorte tourne, ce qui reste `kinds[].resource` :

```json
{
  "kinds": [
    { "kind": "agentTests", "resource": "local", "allowed": ["mac-mini", "builder", "github"] },
    { "kind": "prReady", "resource": "mac-mini", "allowed": ["mac-mini", "builder", "github"] },
    { "kind": "nightly", "resource": "github", "allowed": ["mac-mini", "builder", "github"] },
    { "kind": "release", "resource": "mac-mini", "allowed": ["mac-mini"] }
  ]
}
```

Cet extrait est ce que donne `sf ci placement --json` pour un projet qui prête `mac-mini` (de confiance, piloté par un exécuteur) et `builder` (sans confiance, une machine Linux) et dont les builds de
release ont besoin de secrets, alors que GitHub ne les garde pas. Les PR d'un fork ont leur propre `allowed` dans `forkPullRequests`, qui vaut `["github"]` sous la règle du fork.

**Une CLI en retard d'une version.** Enregistrer `whenBusy` donne un manifeste qu'une CLI de la version précédente refuse de traiter, et c'est voulu. Cette CLI ne liste pas la clé : elle la signale
(`carries "whenBusy", which the manifest never holds`), lit la machine sans elle, et **refuse `sf ci generate`, `sf ci policy set`, `sf ci machine commit`, `sf ci machine join` et
`sf ci machine verify`** tant que la clé n'est pas retirée ou la CLI mise à jour : ce sont les commandes qui écrivent un workflow, ou réécrivent le bloc, d'après ce qu'elles lisent. Elle pourrait
ignorer une clé inconnue d'un engagement et continuer, jamais sans risque : elle ne sait pas distinguer une clé sans effet d'un plafond qu'une version ultérieure ajoute, et **un engagement ignoré est
une promesse rompue**, la machine étant prêtée au-delà de ce que son propriétaire s'engage à donner. Elle lit et signale tout de même (`sf ci placement`, `sf ci resources list`, `sf ci report`), la
clé figurant dans les problèmes. Une équipe partage le manifeste : mettez à jour la CLI de chaque clone avant que l'un de vous enregistre `whenBusy`.

**Un job envoyé ailleurs n'est pas un déplacement.** Un job qu'un exécuteur a envoyé à une autre ressource y a tourné une fois : la sorte n'a pas bougé, le placement est inchangé, et `sf ci placement`
dit où tourne chaque sorte, d'après le manifeste et les contraintes, **sans jamais lire le journal** (une spécification le tient). `sf ci events` dit chacun de ces jobs, et le dit.

**Ce qu'il raconte en retour.** Un exécuteur écrit ce qu'il fait dans un journal du répertoire Git du clone, un objet JSON par ligne, et rien d'autre : [Rapport d'usage](#rapport-d-usage) en donne le
fichier et les clés, et [Événements de l'exécuteur](#evenements-de-l-executeur) la lecture. Le journal est la seule chose qu'un exécuteur écrit ici. Il ne modifie jamais `.saasfoundry.json`, qui reste
à vous.

### Un exécuteur est-il présent

`sf ci executor` dit si un exécuteur avec une interface est sur cet ordinateur, pour qu'une session puisse vous y renvoyer. Celui qu'il cherche est MoltenTerm. Il lance `molten version` avec la
commande `molten` du `PATH` de ce terminal, puis `molten help`, à laquelle MoltenTerm ne répond que dans un de ses terminaux. Un `molten` dans le checkout, dans un autre worktree de son dépôt (le
checkout principal compris), dans un dépôt qui le contient, dans un dossier `node_modules`, derrière une entrée relative du `PATH` ou derrière un lien vers l'un d'eux n'est jamais lancé, puisqu'un
projet pourrait livrer le sien. Un dépôt à la racine de votre dossier personnel ou au-dessus ne compte pas.

```text
Executor: none detected, no molten command is on the PATH of this terminal.
Nothing in the CI depends on it: the manifest, the placement and every sf ci command are the same without it.
```

`--json` est versionné (`executorVersion`) et porte `detected`, `name`, `version`, `terminal` (ce terminal est un de ceux de l'exécuteur) et `reason` (pourquoi aucun n'est détecté, ou `null`). Elle ne
change rien, sort en `0` pour toute réponse et en `1` hors d'un checkout Git. Elle dit qu'une application est là, pas qu'elle pilote vos machines : la machine d'un exécuteur ne fait tourner aucun job
tant qu'un exécuteur ne la pilote pas, et SaaSFoundryAI n'en démarre aucun.

## Prêter une machine

`sf ci machine` intègre une machine que vous prêtez à la CI en trois étapes, dont chacune est à vous d'autoriser (une quatrième, `verify`, lit un runner ensuite). `analyze` se connecte à la machine
avec votre consentement, la lit avec des commandes en lecture seule, et affiche ce qu'il a trouvé avec un engagement pour commencer. `commit` enregistre ce que vous en engagez, sous son label, dans
`ci.resources.machines`, après vous avoir montré le changement. `join` dit ensuite comment la machine participe à la CI, comme runner (une machine Linux) ou par un exécuteur
([Rejoindre la CI](#rejoindre-la-ci)), et `verify` dit si les limites d'un runner sont en vigueur ([Vérifier les limites d'un runner](#verifier-les-limites-d-un-runner)). Quand vous cessez de prêter
la machine, `remove` la retire à nouveau ([Retirer une machine](#retirer-une-machine)). Aucune des quatre premières ne décide où tourne un travail : cela reste à [`sf ci policy set`](#politique).
`remove` est celle qui doit dire où va le travail, car une machine qui part emporte son travail : elle montre où va chaque sorte de travail, et ne l'écrit qu'une fois que vous l'avez validé.

### Analyser une machine

```bash
sf ci machine analyze <label> [--ssh <alias>] [--window <minutes>] [--yes] [--dry-run] [--json]
```

`<label>` nomme la machine dans le manifeste (au plus 32 lettres et chiffres joints par un seul `_` ou `-` ; un nom d'hôte ou une adresse est refusé). `--ssh` est l'alias que votre configuration SSH
donne à la machine ; la première fois, il se passe une fois, et le clone s'en souvient pour ce label.

- **Votre consentement vient d'abord, et il est donné à la commande.** Sans `--yes`, la commande affiche les commandes exactes qu'elle lancerait, ne se connecte à rien et sort avec `2` ; à un
  terminal, elle demande à la place, et la réponse par défaut est non. `--json` ne demande jamais : il affiche le même refus en JSON et sort avec `2`. Un agent de code vous montre ces commandes et ne
  passe `--yes` que sur votre réponse ; le hook de garde refuse l'exécution réelle à un agent délégué. `--dry-run` affiche les commandes et ne se connecte à rien, quoi qu'on passe d'autre, et n'a pas
  besoin d'alias : c'est ainsi que vous lisez les commandes d'une machine que le clone ne connaît pas encore. Le consentement dit de qui est l'alias que la commande utilise, celui que vous avez passé
  ou celui dont le clone se souvient pour ce label, et ne l'affiche jamais.
- **Elle ne fait que lire.** Une première connexion lance `uname -srm` pour connaître le système. Une seconde session lance le catalogue fixe de commandes en lecture seule de ce système (les cœurs, la
  mémoire, les disques, ce qui tourne et écoute, les signes d'un hébergement mutualisé, les images Docker) et lit la charge sur une fenêtre de 1 à 60 minutes (10 par défaut), une fois toutes les 30
  secondes, dans cette même session : une connexion, pas une par échantillon. Rien n'est installé, écrit ni démarré sur la machine ; la machine enregistre la connexion SSH dans ses propres journaux.
  Elle ne demande aucun mot de passe (elle utilise la connexion que votre agent SSH et votre configuration donnent déjà), et une clé d'hôte qu'elle ne connaît pas termine la session au lieu d'être
  acceptée : connectez-vous d'abord une fois à la main. Les cœurs et la mémoire sont ce que `nproc` et `/proc/meminfo` montrent à la session, ce qui, sur une machine qui est elle-même un conteneur ou
  une machine virtuelle, peut être ce de son hôte : une machine dont le conteneur est limité à 3 cœurs et 4 Go a été lue avec 10 cœurs et 15,66 Go. Les limites du conteneur (son cgroup) ne sont pas
  lues : abaissez vous-même les plafonds proposés (`--max-cores`, `--max-memory-gb`) à ce que la machine reçoit vraiment.
- **Ce que la machine répond est une donnée.** Les caractères de contrôle et de bidirectionnalité sont retirés avant tout affichage, et le texte n'est jamais exécuté, jamais suivi, et ne décide jamais
  d'un consentement ni d'une limite.
- **L'alias et le résultat restent sur votre ordinateur.** Ils sont gardés dans `saasfoundry/ci-machines/machines.json` du répertoire Git du clone, hors du contrôle de version, lisibles par vous seul
  (mode `0600`, dans un dossier à eux, créé `0700` : le dossier `saasfoundry` au-dessus est partagé avec d'autres fonctions, et son mode est laissé tel quel), partagés par les worktrees du clone, et
  le fichier est refusé s'il est un lien ou lisible par d'autres. Les commandes qui tournent en même temps (plusieurs `analyze` pour plusieurs machines) passent chacune à leur tour sur un verrou :
  aucune ne perd le travail d'une autre. Un verrou dont la commande a disparu est levé (aussitôt quand le processus qui l'a pris n'existe plus, et au bout de quelques secondes quand une commande
  arrêtée dans son tout premier instant l'a laissé vide). `machines.lock` est un fichier : un dossier ou un lien à sa place n'est pas un fichier de verrou, donc la commande le dit aussitôt et vous
  demande de le supprimer, au lieu d'attendre ce qu'aucune attente ne peut libérer, et elle ne le supprime jamais elle-même. L'alias n'est jamais affiché, jamais enregistré dans `.saasfoundry.json` et
  jamais mis dans une erreur. `analyze` n'écrit rien d'autre : le manifeste est inchangé.
- **Un résultat qui ne peut pas être gardé se découvre avant la connexion.** Une fois votre consentement donné, et avant de se connecter, `analyze` vérifie que le magasin peut être écrit (ses
  dossiers, son verrou et son fichier), pour qu'une connexion et une fenêtre d'échantillonnage allant jusqu'à 60 minutes ne soient pas dépensées pour un rapport qui serait jeté. Quand il ne le peut
  pas, la commande sort en `1` sans avoir touché la machine et dit quoi corriger. Quand l'écriture échoue malgré tout ensuite (une autre commande a pris le verrou entre-temps), le rapport est affiché
  quand même, suivi de la raison pour laquelle il n'a pas été gardé, et la commande sort en `1` : `--json` l'affiche avec un `kept` vide.
- **Le rapport reste lui aussi sur votre ordinateur.** Il décrit une machine qui peut servir d'autres personnes : il ne va donc dans aucun ticket, aucune pull request, aucun commit ni aucune page de
  SRS. Une machine qui ressemble à un hébergement web mutualisé le dit en premier : ses conditions interdisent très probablement la CI.

Pour une machine qui répond comme un petit serveur Linux, le rapport se lit ainsi :

```text
Analysis of a lent machine (read-only)

  System: linux x64, kernel "5.15.0-91-generic" (the machine's own text)
  Cores: 4
  Memory: 7.77 GB, 5.17 GB available
  Disk (/): 78.24 GB, 48.24 GB free, 39% used
  Disk (home directory): 78.24 GB, 48.24 GB free, 39% used

What runs:
  Web servers: nginx
  Databases: postgres
  Containers: containerd, docker
  Runtimes: node
  Docker: 2 running: example/web-app:2.4.1, redis:7-alpine
  6 other processes or services, not named.
  Listening TCP ports: 22, 80, 443, 3000, 5432

  Load over the window: 20 of 20 samples, 30 seconds apart
    one-minute average: min 0.41, mean 0.57, 90th percentile 0.71, max 0.88
    per core: min 0.1, mean 0.14, 90th percentile 0.18, max 0.22
  Free: about 3.3 of 4 cores, 5.17 GB of memory, 48.24 GB of disk
  History: 2 days kept by the machine (sysstat), read by the hour.

No sign of shared hosting was found.

Proposed commitment (yours to change; nothing is recorded by this report):
  cores:      2
  memory:     2.5 GB
  disk:       24 GB
  window:     every day 23:00-06:00 (measured)
  priority:   low, since something is served here
  load limit: no job above 0.43 per core

Questions for you:
  1. Is this machine yours alone, or does it also serve sites, services or other people?
  2. Which sites does it serve that the CI must not slow down, and past what response time, in milliseconds, should the CI give way?
  3. May secrets (signing keys, tokens) be used by jobs that run on this machine?

Nothing was installed, written or started on the machine. Its own logs record the SSH login, which is the system's doing and not the analysis's.
This report stays on your computer: it describes a machine that may serve other people, so it goes into no ticket, no pull request, no commit and no SRS page.

The SSH alias and a summary of this analysis are kept in the Git directory of this clone, outside version control.
To record a commitment for mac-mini: sf ci machine commit mac-mini --from-analysis (it shows the change first, and writes only what you validate).
```

La proposition est un point de départ, pas une décision : les trois questions sont celles auxquelles vous seul pouvez répondre, et `commit` prend vos réponses sous forme d'options. `--json` affiche le
même rapport sous forme d'objet versionné (`analysisVersion`), avec la phrase qui termine le texte dans `nextStep` (`null` quand le rapport n'a pas pu être gardé). La prochaine étape qu'elle affiche
est une étape qui marche : une machine qui ressemble à un hébergement mutualisé n'a pas d'étape `--from-analysis` (rien ne lui est proposé), mais celle qui donne vos propres valeurs et
`--terms-allow-ci` ; une analyse qui s'est arrêtée tôt reçoit le conseil de la relancer. Un mot après le label, ou après `--`, est refusé (sortie `1`), jamais lu comme une option. La sortie de la CLI
reste en anglais, dans les deux langues de cette page. Quand l'analyse d'une machine Linux ne trouve pas Docker, ou ne peut pas le lire pour le compte qui s'est connecté, le rapport dit ce dont un
runner a besoin et comment l'installer ([Ce qu'un runner prêté doit avoir](#ce-qu-un-runner-prete-doit-avoir)).

### Enregistrer ce que vous prêtez

```bash
sf ci machine commit <label> [--from-analysis] [options] [--yes] [--dry-run] [--json]
```

`commit` enregistre la machine dans `ci.resources.machines` sous son label : la plateforme, si les secrets peuvent y aller, et l'engagement (les plafonds, les fenêtres, la priorité, la limite de
charge, les sites à protéger et ce que fait un exécuteur quand la machine est occupée). Il construit l'entrée clé par clé, à partir de ce qui est déjà enregistré, puis de la proposition de la dernière
analyse quand `--from-analysis` est passé, puis de vos options, qui l'emportent.

| Option                                            | Ce qu'elle enregistre                                                                                                                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--platform`, `--arch`                            | `linux`, `macos` ou `windows`, et `x64` ou `arm64`. La plateforme est obligatoire pour une machine qui n'a pas été analysée ; `--from-analysis` la prend de l'analyse                 |
| `--trusted`, `--not-trusted`                      | Si les secrets (certificats de signature, clés) peuvent aller sur la machine. Une nouvelle machine n'est pas de confiance tant que vous ne le dites pas                               |
| `--max-cores`, `--max-memory-gb`, `--max-disk-gb` | Les plafonds de ce que la CI peut utiliser. Un plafond absent veut dire aucune limite de cette sorte                                                                                  |
| `--window "mon-fri 20:00-07:00"` (à répéter)      | Quand la machine est prêtée : des jours (`mon-fri`, `sat,sun`, `daily`) et une plage horaire, qui peut passer minuit. Elle remplace les fenêtres déjà enregistrées                    |
| `--timezone`                                      | La zone IANA dans laquelle les fenêtres sont lues, comme `Europe/Paris`                                                                                                               |
| `--low-priority`, `--no-low-priority`             | Si les jobs tournent en basse priorité                                                                                                                                                |
| `--max-load-per-core`                             | Aucun job ne démarre au-dessus de cette charge moyenne sur une minute par cœur                                                                                                        |
| `--protect blog:800` (à répéter)                  | Un site que la machine sert et que la CI ne doit pas ralentir : son label et un temps de réponse en millisecondes                                                                     |
| `--site-url blog=<address>` (à répéter)           | L'adresse d'un site protégé. Elle reste dans ce clone, jamais dans le manifeste, et c'est la seule chose ici qui porte une adresse                                                    |
| `--when-busy wait\|next`                          | Ce que fait un exécuteur d'un job quand la machine dépasse un engagement : l'attendre (par défaut) ou aller à la ressource suivante que sa sorte peut utiliser. Refusé pour un runner |
| `--terms-allow-ci`                                | Seulement pour une machine qui ressemble à un hébergement mutualisé : vous avez vérifié que les conditions de son hébergeur autorisent des jobs de CI. N'est pas enregistré           |
| `--clear <key>` (à répéter)                       | Retire une valeur enregistrée : `max-cores`, `max-memory-gb`, `max-disk-gb`, `max-load-per-core`, `timezone`, `windows`, `protect`, `when-busy` ou `low-priority`                     |

- **Une valeur ne disparaît que si vous le dites.** Une option que vous omettez garde sa valeur enregistrée ; `--clear <key>` est le seul moyen d'en retirer une, et l'aperçu la montre comme tout autre
  changement (`cores 2 -> none`). Elle l'emporte sur une proposition de l'analyse, et elle est refusée (sortie `1`) avec l'option qui fixe la même clé. Retirer `protect` laisse les adresses gardées
  dans ce clone où elles sont, et le dit.
- **Il montre avant d'écrire.** `commit` affiche la machine telle qu'elle sera enregistrée et ce qui change (les sortes de travail qui tourneraient ailleurs sous les contraintes, avec la raison), puis
  demande votre validation : `--yes`, ou une réponse à un terminal. Sans elle, la commande sort avec `2` et n'écrit rien ; `--dry-run` montre la même chose et n'écrit jamais ; `--json` ne demande
  jamais.
- **Il dit où la machine pourrait servir.** Après le changement, `commit` affiche où tourne chaque sorte de travail maintenant, et les sortes que la machine pourrait prendre sous les contraintes dures
  (une sorte qui a besoin de secrets sur une machine qui n'est pas de confiance n'en fait pas partie, avec la raison). Il n'en déplace aucune, et il affiche la commande qui le ferait :
  `sf ci policy set fixed <label>`, qui montre le placement qu'elle donne et ne l'écrit qu'une fois que vous l'avez validé. `--json` porte la même chose sous `change.candidates` et
  `change.policyCommand`.
- **Il écrit le label et l'engagement, rien d'autre.** Le manifeste ne porte jamais une adresse, un nom d'hôte, un utilisateur, un alias SSH ni une clé ; `commit` refuse une entrée qui en porterait
  une, et vérifie que l'entrée se relit exactement comme montrée. Il ne touche ni `ci.policy` ni `ci.placement` : quand une sorte de travail se déplacerait, l'aperçu le dit, et `sf ci policy set` et
  `sf ci generate` sont les commandes qui enregistrent et appliquent un placement.
- **Il dit d'où vient chaque valeur.** Avec `--from-analysis`, l'aperçu donne la date de l'analyse et si elle est allée au bout, puis marque chaque valeur comme proposée par l'analyse, passée avec une
  option, enregistrée (déjà dans le manifeste) ou le défaut d'une nouvelle machine, et nomme la valeur enregistrée qu'une proposition remplace. Une fenêtre qui est un défaut, parce que la machine
  gardait trop peu d'historique de charge pour en mesurer une, est dite non mesurée. `--json` porte les mêmes faits sous `provenance`. Une analyse interrompue est refusée (elle repose sur une partie
  des lectures), de même qu'une analyse d'une autre plateforme que celle que vous passez avec `--platform` ou que celle qui est enregistrée, et une analyse de plus de 7 jours est utilisée avec une
  note qui donne sa date.
- **Les plafonds sont tenus face à la machine.** Ce qu'une machine dit de sa taille est une donnée, donc un plafond n'en est jamais tiré sans contrôle : un plafond que vous donnez, ou qu'une
  proposition fait, au-dessus des cœurs, de la mémoire ou du disque que la dernière analyse a mesurés est refusé (sortie `1`), en nommant cette capacité. Sans analyse à laquelle comparer (aucune
  gardée, celle d'une autre plateforme, ou une qui n'a pas lu cette taille), le plafond passe et l'aperçu dit qu'il n'a pas été comparé à la machine. Un plafond déjà enregistré que l'exécution laisse
  tel quel n'est jamais refusé (elle ne l'a pas fixé), mais quand il dépasse ce que la dernière analyse a mesuré, l'aperçu le signale et `--json` le liste sous `provenance.capacity.recordedAbove` ; le
  code de sortie ne change pas.
- **L'hébergement mutualisé demande votre parole, et elle est dite en premier.** Quand la dernière analyse de la machine a trouvé des signes d'un hébergement web mutualisé, `commit` affiche cette
  déclaration et refuse (sortie `2`) tant que vous ne passez pas `--terms-allow-ci`, après avoir vérifié les conditions de l'hébergeur. C'est la première chose contrôlée : aucun aperçu et aucune
  proposition ne la précède, `--dry-run` et `--from-analysis` compris.
- **Un bloc `ci` qui n'est pas valide n'est jamais écrit.** Un bloc qui signale un problème, ou qui a changé depuis l'aperçu, arrête la commande : corrigez-le, puis relancez-la. Un mot après le label,
  ou après `--`, est refusé (sortie `1`) et n'écrit rien.
- **Il dit ce qu'un changement de l'engagement d'un runner demande encore.** Le workflow tient les fenêtres, la charge, le disque et les limites du conteneur de service tels que `sf ci generate` les a
  écrits, et le service du runner tient les plafonds et la priorité que son script de limites a écrits. Quand un enregistrement les change pour une machine enregistrée comme runner, `commit` le dit
  dans l'aperçu (`Once recorded: ...`) puis après l'écriture : lancez `sf ci generate` et poussez (quand une sorte de travail que le workflow place est sur cette machine), et relancez le script de
  limites, ou retirez son fichier quand il ne reste ni plafond ni priorité. `--json` les donne sous `followUp` (`id` : `generate` ou `limits`, et `text`).
- **Un label que GitHub donne déjà aux runners vaut un avertissement.** `commit` enregistre un engagement et jamais la façon dont la machine est pilotée : il ne peut donc pas savoir si la machine sera
  enregistrée comme runner ou seulement pilotée par un exécuteur, et il ne refuse rien. Il avertit, pour une nouvelle machine comme pour une machine déjà enregistrée, quand le label est l'un de ceux
  que GitHub donne à tout runner auto-hébergé (`self-hosted`, `linux`, `macos`, `windows`, `x64`, `x86`, `arm`, `arm64`) ou le nom d'un runner hébergé par GitHub (`ubuntu-latest`, `macos-15`,
  `windows-2025` et les autres de la liste des runners hébergés par GitHub, dont le lien est sous [Rejoindre la CI](#rejoindre-la-ci)), quelle que soit la casse. Une telle machine ne peut être pilotée
  que par un exécuteur, car `sf ci machine join --as runner` et `sf ci generate` refusent le label ; pour la piloter comme runner, enregistrez-la sous un label bien à vous. Un nom qui commence
  seulement comme l'un d'eux, tel que `macos-mini` ou `ubuntu-box`, est un label ordinaire et n'avertit pas.

```bash
sf ci machine commit mac-mini --from-analysis --window "mon-fri 20:00-07:00" --timezone Europe/Paris --protect blog:800 --site-url blog=https://example.com/health --not-trusted --yes
```

```text
Machine mac-mini: new
  linux x64, not trusted, 2 cores at most, 2.5 GB memory at most, 24 GB disk at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority, no job above a load of 0.43 per core, protects blog (under 800 ms)

No kind of work runs somewhere else because of it.

The placement of each kind of work, before and after:
  agent tests while coding  local      (unchanged)
  pull-request-ready check  local      (unchanged)
  nightly full suites       github     (unchanged)
  release builds            github     (unchanged)

mac-mini could take, under the constraints: agent tests while coding, pull-request-ready check, nightly full suites, release builds.
This command moves none of them. To put work on mac-mini, choose it with sf ci policy set fixed mac-mini (it shows the placement it gives, and writes only after you validate it).

Where the values come from: the analysis of 2026-12-01 (complete), then your flags.
  platform         linux x64            proposed by the analysis
  trusted          no                   passed with a flag
  cores            2                    proposed by the analysis
  memory           2.5 GB               proposed by the analysis
  disk             24 GB                proposed by the analysis
  windows          mon-fri 20:00-07:00  passed with a flag
  time zone        Europe/Paris         passed with a flag
  low priority     yes                  proposed by the analysis
  load per core    0.43                 proposed by the analysis
  protected sites  blog (under 800 ms)  passed with a flag

Will keep in this clone only, never in the manifest: the address of blog.

Writes this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.
Recorded in .saasfoundry.json.
The address of blog is kept in the Git directory of this clone, outside version control.
sf ci placement shows where each kind of work runs now; sf ci policy set records a placement.
```

## Ce qu'un runner prêté doit avoir

Les runners hébergés par GitHub ont tout cela : rien ne le dit avant qu'un job échoue sur une machine que vous prêtez. Un runner en a besoin avant son premier job :

| Outil                                                             | Projets           | Sur Debian et Ubuntu                                                                                                                        |
| ----------------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker, utilisable par l'utilisateur qui fait tourner le runner   | tous              | `sudo apt-get install -y docker.io`, `sudo usermod -aG docker <user of the runner>`, puis redémarrez le service du runner                   |
| `psql`, le client PostgreSQL                                      | `api`, `monorepo` | `sudo apt-get install -y postgresql-client`                                                                                                 |
| Les navigateurs de Playwright (non vérifié sur une vraie machine) | `monorepo`, `web` | Sans sudo sans mot de passe, lancez `sudo npx playwright install-deps` une fois, puis `npx playwright install` avec l'utilisateur du runner |

**Faire partie du groupe docker donne les droits root sur la machine** : ne prêtez donc Docker que sur une machine dont vous l'acceptez. Les navigateurs : le `npm ci` de l'application web les
télécharge en CI avec `npx playwright install --with-deps`, qui lance `apt-get` par `sudo` ; un utilisateur du runner sans sudo sans mot de passe n'obtient aucun navigateur, seulement un
avertissement. C'est lu dans les sources de Playwright et n'a pas été vu sur une machine prêtée. Le workflow vérifie ce qu'une commande shell peut dire
([les outils de la machine](#l-engagement-d-une-machine-pretee)), `sf ci machine join --as runner` affiche cette liste, et `sf ci guide lend` la dit à l'étape qui prête la machine.

## Rejoindre la CI

`sf ci machine join` est la dernière étape du prêt d'une machine : il dit comment la machine participe à la CI, et l'enregistre dans `via` de l'entrée de la machine dans `ci.resources.machines`.
L'engagement reste ce que `commit` a enregistré.

```bash
sf ci machine join <label> --as runner|executor [--yes] [--dry-run] [--json]
```

| `--as`     | Ce que cela veut dire                                                                                                                                                                                   | Ce que fait la commande                                                                                                                                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runner`   | Une machine Linux est enregistrée comme [runner auto-hébergé](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners) du dépôt, sous son label, et les jobs placés dessus y vont | Affiche un kit, un script shell que vous lisez et lancez **sur la machine**, puis un second script qui tient son service aux plafonds, et enregistre `via: runner` une fois que vous l'avez validé |
| `executor` | Un exécuteur qui joint la machine en SSH la pilote. C'est ce qu'est une machine quand rien ne dit le contraire, et la seule façon dont un Mac ou une machine Windows rejoint la CI                      | Enregistre `via: executor` une fois que vous l'avez validé, et dit ce que vous déclarez dans l'exécuteur. Il n'affiche aucun kit                                                                   |

- **Il faut un engagement.** Une machine rejoint la CI dans ce que son propriétaire engage. Un label qu'aucune entrée de `ci.resources.machines` ne porte, et une entrée qui n'enregistre aucun
  engagement, sont refusés (sortie `2`) avec la commande qui l'enregistre, `sf ci machine commit <label>`. Le refus ne répète jamais un label que personne n'a enregistré.
- **Un Mac ou une machine Windows rejoint la CI par un exécuteur seulement.** `--as runner` refuse une machine enregistrée comme `macos` ou `windows` (sortie `2`, raison `unsupported-platform`) avant
  de lire le dépôt ou de produire quoi que ce soit, et dit d'utiliser `--as executor` : cette version tient un runner à ses cœurs et à sa mémoire avec les limites de service de systemd, qui existent
  sur Linux, et un Mac ou une machine Windows n'a rien qu'elle puisse poser et vérifier à leur place : un runner y prendrait des jobs sans tenir aucune promesse. Un runner Linux reçoit des plafonds
  qui sont appliqués (ci-dessous). Le même refus tient de l'autre côté, comme quatrième [contrainte](#contraintes), `runner-limits` : un Mac ou une machine Windows que le manifeste enregistre déjà
  avec `via: runner` ne reçoit aucune sorte de travail, `sf ci generate` et `sf ci policy set` refusent avec la même raison, et rien n'est déplacé ailleurs sans un mot. Enregistrez-la plutôt comme
  celle d'un exécuteur (`sf ci machine join <label> --as executor`). Une machine Windows que vous déclarez à la main se lit de la même façon : un exécuteur la pilote. Il n'y a de kit pour aucune des
  deux : les versions du runner que le kit épingle sont celles de Linux (x64 et arm64).
- **Le CLI ne lance rien sur la machine.** Il ne se connecte à rien, n'enregistre aucun runner, ne lit aucune configuration SSH ni le magasin du clone, et n'y démarre aucun processus. Le kit est à
  vous : vous le lisez, vous l'enregistrez sur la machine et vous l'y lancez.
- **Le jeton d'enregistrement reste sur la machine.** Le kit le lit dans la variable d'environnement `SF_RUNNER_TOKEN`, dans le shell où vous le lancez. Obtenez le jeton dans les réglages du dépôt
  (Settings, Actions, Runners, New self-hosted runner) : GitHub le rend valable une heure. Ce n'est jamais un argument de cette commande : `--token` et `--registration-token` sont refusés (sortie
  `1`), sans un mot de ce qui a été donné, de même que tout autre mot après le label. Rien ne le demande à l'invite, et la sortie, le JSON et le manifeste ne le portent jamais.
- **Un dépôt public est refusé, de même qu'un dépôt qu'on n'a pas pu lire.** Une pull request d'un fork exécute le fichier de workflow qu'elle porte : aucune condition d'un workflow ne tient donc le
  code d'un fork loin d'un runner auto-hébergé. `--as runner` est refusé (sortie `2`) quand le dépôt est public, et quand sa visibilité n'a pas pu être lue (le côté prudent) : même lecture et mêmes
  mots que [`sf ci generate`](#definitions). Aucune option ne le lève, `--yes` et `--dry-run` compris. `--as executor` ne lit aucune visibilité. Le kit vaut pour un dépôt sur github.com et pour une
  machine Linux : un remote de push sur un autre hôte est refusé (sortie `2`) avec le conseil d'enregistrer le runner à la main, ou d'utiliser `--as executor`.
- **Ce que fait le kit.** C'est un script `sh` composé seulement de valeurs contrôlées : le label, le dépôt, le système et l'architecture de la machine, et la version du runner qu'il épingle (version
  2.339.1, avec le SHA-256 de chacune de ses deux archives, Linux x64 et Linux arm64). Il s'arrête sauf s'il tourne en utilisateur ordinaire, jamais en root, sur une machine du système que le label
  enregistre. Il télécharge la version épinglée en HTTPS, compare son SHA-256 à celui épinglé **avant de décompresser quoi que ce soit**, la décompresse dans `actions-runner-<label>` de votre dossier
  personnel (il ne réutilise ni ne remplace jamais un dossier déjà là), et enregistre le runner avec `config.sh --unattended`, sous le label, en donnant le jeton au runner par son environnement et
  jamais par un argument. Ce n'est pas `curl | sh`, il n'utilise pas `sudo`, il n'installe aucun service (il nomme les commandes `svc.sh` à lancer) et il n'affiche rien du jeton.
- **Le jeton n'arrive qu'à un seul programme, le runner.** `SF_RUNNER_TOKEN` est exportée vers chaque programme lancé depuis le shell où vous l'avez définie : le kit la copie donc dans une variable
  qui lui est propre et fait `unset SF_RUNNER_TOKEN` avant de lancer le moindre programme (`id`, `curl`, `tar`) ; seul `config.sh` est lancé avec le jeton, par l'unique variable où le runner le lit.
  Le runner lit aussi ses options dans des variables `ACTIONS_RUNNER_INPUT_<NOM>`, quelle que soit la casse (`REPLACE`, `URL`, `NAME`, `LABELS`...) : une variable laissée dans votre environnement
  changerait ce qui est enregistré sans un mot dans le script que vous avez lu, donc le kit s'arrête quand l'une d'elles est définie, nomme la variable et ne dit jamais ce qu'elle contient. Retirez-la
  (`unset`) et relancez le kit.
- **Un label que GitHub donne déjà aux runners est refusé.** GitHub donne à tout runner auto-hébergé les labels `self-hosted`, son système (`linux`, `macos`, `windows`) et son architecture (`x64`,
  `x86`, `arm`, `arm64`), et nomme les runners qu'il héberge `ubuntu-latest`, `macos-15`, `windows-2025` et ainsi de suite (les runners standard, avec leurs formes `-arm`, `-intel`, `-large` et
  `-xlarge`, comme [la liste de GitHub](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) les donne). Un job demande chacun des labels qu'il nomme : une machine enregistrée
  sous `linux` est donc choisie aussi par tous les autres runners Linux, et le travail de `[self-hosted, linux]` pourrait aller sur une machine qui n'est pas celle que vous avez prêtée. `--as runner`
  refuse un tel label (sortie `2`, quelle que soit la casse : `Linux` comme `linux`) avant de rien lire, et `sf ci generate` refuse d'écrire un `runs-on` qui en porte un. `sf ci machine commit` se
  contente de l'avertir, puisqu'il ne peut pas savoir que la machine sera un runner, de sorte qu'un manifeste reste lisible. `--as executor` l'accepte : le label n'y est qu'un nom. Un nom qui commence
  seulement comme l'un d'eux (`macos-mini`, `ubuntu-box`, `windows-laptop`) est un label ordinaire, bien à vous, et rien n'est refusé.
- **Un runner reste enregistré tant que vous ne le retirez pas.** Enregistrer la machine comme celle d'un exécuteur change le manifeste et ne retire rien de GitHub : un runner que le kit a enregistré
  continue de prendre les jobs qui nomment son label. Retirez-le **avant** de rendre le dépôt public (un runner resté enregistré sur un dépôt public exécute le code des pull requests de n'importe quel
  fork). Sur la machine, dans `actions-runner-<label>` de votre dossier personnel : `./svc.sh stop`, puis `./svc.sh uninstall` si vous avez installé son service (avec `sudo` sous Linux), puis
  `./config.sh remove`, qui demande un jeton de retrait que vous collez à son invite (GitHub le donne sous Settings, Actions, Runners, le runner, Remove, et il expire) ; **Force remove this runner**
  sur cette page le fait quand la machine est injoignable. Le kit affiche ces étapes à la fin, l'aperçu de `--as runner` répète l'avertissement, et `--as executor` affiche les étapes pour une machine
  enregistrée comme runner. Cette commande ne retire rien et ne demande jamais de jeton de retrait non plus.
- **Les plafonds sont un second script, que vous lisez et lancez avec `sudo`.** Quand l'engagement porte un plafond de cœurs ou de mémoire, ou une priorité basse, `join` affiche un second script,
  après le kit, que vous lisez et lancez avec `sudo` sur la machine (environ 110 lignes, qui s'ouvrent sur un long commentaire disant ce qu'il fait et ce qu'il ne fait pas) : le kit tourne en
  utilisateur ordinaire, et un drop-in systemd vit sous `/etc/systemd/system`, où seul root écrit. Le script ne prend aucun jeton, ne lit ni n'écrit rien sur le réseau, et ne fait qu'une chose : il
  écrit le fichier `/etc/systemd/system/<service>.d/saasfoundry-limits.conf` pour le service du runner et lance `systemctl daemon-reload`. Il **ne démarre, n'arrête, n'active ni ne désactive jamais un
  service**, et ne change rien au fichier d'unité que `svc.sh` a écrit. Il s'arrête, sans rien écrire, sauf s'il tourne en root sur Linux avec systemd et la hiérarchie cgroup unifiée (cgroup v2),
  depuis le dossier du runner, où `svc.sh install` a laissé le fichier `.service` qui nomme l'unité : le nom doit être celui pour lequel il a été produit (quelle que soit la casse de ses lettres, que
  GitHub ne distingue pas : il travaille alors sur le nom que le fichier porte), le fichier d'unité doit être installé et tourner depuis ce dossier, ce dossier ne doit avoir aucun saut de ligne dans
  son nom, et le service ne doit être ni en marche, ni en démarrage, ni en arrêt (un service dans l'un de ces états prend des jobs, ou va en prendre, sans les limites : seuls `inactive`, `failed` et
  `unknown` le laissent écrire). Si `systemctl daemon-reload` échoue une fois le fichier écrit, il dit ce qui a été écrit et quoi faire (lancer le rechargement vous-même, ou retirer le fichier), et le
  service ne doit pas être démarré. C'est la forme la plus sûre pour un CLI qui n'a aucun droit d'administration : rien ne s'exécute tout seul, et rien n'y a été lancé pour vous. Les directives
  viennent de l'engagement, et rien d'autre n'est écrit :

  | L'engagement                      | Le drop-in                                                                                                                                                                                               |
  | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `--max-cores 2`                   | `CPUQuota=200%` (100 % vaut un cœur)                                                                                                                                                                     |
  | `--max-memory-gb 4`               | `MemoryMax=4096M`, `MemorySwapMax=0` (pour que le plafond ne soit pas contourné par le swap) et `OOMPolicy=continue` (voir plus bas). Un plafond sous 64 Mio est refusé : aucun runner ne démarre dedans |
  | un plafond de cœurs ou de mémoire | `TasksMax=`, 1024 tâches par cœur engagé et au moins 4096, pour qu'un job ne puisse pas épuiser la table des processus d'une machine qui en sert d'autres                                                |
  | `--low-priority`                  | `Nice=19`, `CPUWeight=1` (la plus petite part quand la machine est occupée ; la valeur par défaut est 100) et `IOSchedulingClass=idle`                                                                   |

  systemd documente les directives dans [systemd.resource-control](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html),
  [systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) et [systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
  (`OOMPolicy=`, disponible depuis systemd 243), et le dossier des drop-ins dans [systemd.unit](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html). GitHub documente le service
  du runner, `svc.sh` et son fichier `.service` dans
  [Configuring the self-hosted runner application as a service](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/configure-the-application). Les fenêtres, la charge et le
  disque ne sont pas des limites d'un service : le workflow les vérifie au démarrage d'un job ([l'engagement d'une machine prêtée](#l-engagement-d-une-machine-pretee)).

- **Ce que voit un job qui dépasse le plafond de mémoire.** Le noyau tue un processus du cgroup du service, choisi par son score (surtout la mémoire qu'il utilise) : l'étape du job échoue avec le
  **code de sortie 137** et `Killed` dans son journal. Sous le réglage par défaut de systemd, `OOMPolicy=stop`, l'unité s'arrêterait alors tout entière : son état devient `failed` avec
  `Result=oom-kill`, elle n'est pas relancée, et le runner ne prend plus aucun job jusqu'à ce que quelqu'un le redémarre à la main (mesuré sur une vraie machine, avec systemd 255).
  `OOMPolicy=continue`, écrit avec chaque plafond de mémoire, garde le service en marche : seul ce job est perdu, et le suivant s'exécute. Ce qu'il ne fait pas, c'est choisir le processus que le noyau
  tue. Le runner écrit un `oom_score_adj` de 500 pour les processus qu'il lance pour exécuter les étapes d'un job, de sorte qu'ils sont pris avant lui (un job peut le changer par la variable
  `PIPELINE_JOB_OOMSCOREADJ` ; c'est dans `ProcessInvoker.cs` du runner, version 2.339.1), et il lance son worker comme un processus de haute priorité, qui garde ce qu'il hérite. `Runner.Listener`
  lui-même a été mesuré à 0 sur une vraie machine, et rien dans le runner ni dans ce CLI ne le protège davantage : un job fait de nombreux petits processus pourrait, en théorie, encore coûter le
  listener. `verify` lit `OOMPolicy` et dit quand il n'est pas `continue` ; pour un service arrêté après qu'un job a dépassé le plafond, il le dit et dit comment le redémarrer.
- **L'ordre compte, et il est affiché d'un seul bloc.** `sudo ./svc.sh install` active l'unité et ne la démarre pas : lancez-le d'abord, puis `sudo sh <the limits script>` depuis le même dossier, puis
  `sudo ./svc.sh start`. Le service démarre plafonné, et aucun job ne tourne avant que les limites soient en place. **Enchaînez les trois étapes avec `&&`**
  (`sudo ./svc.sh install && sudo sh <the limits script> && sudo ./svc.sh start`) : tapées une par une, l'échec de la deuxième n'empêche pas la troisième, et le service démarrerait sans limite. `join`
  affiche l'enchaînement, et le kit aussi. Si la deuxième étape n'est jamais lancée, le service n'est pas plafonné : il démarre quand quelqu'un le démarre, et au prochain démarrage de la machine,
  parce que la première étape l'a activé. Une machine qui redémarre entre la première étape et la deuxième fait de même. Rien ne peut l'empêcher (systemd n'a pas de « ne démarrer qu'avec un drop-in
  »), c'est pourquoi [`sf ci machine verify`](#verifier-les-limites-d-un-runner) lit ce que le service a vraiment et dit la différence.
- **Pour retirer les limites,** supprimez le seul fichier que le script a écrit et rechargez systemd : `sudo rm /etc/systemd/system/<service>.d/saasfoundry-limits.conf`, puis
  `sudo systemctl daemon-reload`, et redémarrez le service. Le dossier `<service>.d` reste : il peut contenir des drop-ins qui ne sont pas ceux de ce script. Ces drop-ins sont lus dans l'ordre de leur
  nom de fichier, et un drop-in postérieur l'emporte sur celui-ci : un fichier qui se classe après `saasfoundry-limits.conf` et règle la même directive la remplace, et le script ne peut pas voir tous
  ces fichiers. `verify` lit ce que systemd tient vraiment, et en fait foi.
- **Ce que les limites ne tiennent pas.** Le service est un cgroup : les processus que le runner lance sont dedans. Un conteneur qu'un job démarre (`docker run`, `docker compose`, une action de
  conteneur) tourne sous le démon Docker, **hors du cgroup du service** : ces limites ne le tiennent donc pas. Le workflow tient son propre conteneur de service PostgreSQL à la moitié des plafonds
  (`--cpus`, `--memory`), et tout autre conteneur est hors de l'engagement. Quiconque peut modifier le workflow du dépôt peut exécuter du code sur cette machine avec l'utilisateur qui lance le runner,
  et une pull request modifie le workflow qu'elle exécute : prenez un utilisateur sans droits d'administration et sans accès à ce que vous ne prêtez pas, sur un dépôt privé.
- **Pas de hook de début de job.** Le hook de début de job du runner (`ACTIONS_RUNNER_HOOK_JOB_STARTED`) n'est pas utilisé. Le runner peut lancer un script avant chaque job, réglé dans le fichier
  `.env` du runner, et un script qui sort avec un code non nul fait échouer le job,
  [comme GitHub le documente](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/run-scripts). Un refus à cet endroit terminerait l'exécution comme un job en échec, avant
  que le job d'engagement ait tourné : il ne pourrait jamais devenir la vérification `CI / Commitment`, qui rapporte un refus comme action requise et jamais comme un échec des tests, et ce serait un
  second endroit où la fenêtre est décidée, à tenir d'accord avec le premier. Les fenêtres, la charge et le disque restent vérifiés par le workflow, dans le job d'engagement et de nouveau au début de
  chaque job lourd.
- **Il montre avant d'écrire.** `join` affiche l'entrée telle qu'elle sera enregistrée, comment la machine est pilotée avant et après, les sortes de travail qui tourneraient ailleurs sous les
  contraintes, et ce qui change pour la vérification « PR prête » (elle lit les vérifications requises sur GitHub pour un runner, et les statuts locaux pour un exécuteur), puis le kit et le script des
  limites. Il demande votre validation : `--yes`, ou une réponse à un terminal. Sans elle, la commande sort avec `2` et n'écrit rien ; `--dry-run` montre la même chose et n'écrit jamais ; `--json` ne
  demande jamais. Il enregistre `via` et rien d'autre, par la même écriture verrouillée et relue que `commit`, et ne touche ni `ci.policy` ni `ci.placement`. Une machine déjà enregistrée comme montrée
  sort avec `0`, n'écrit rien et affiche de nouveau le kit.
- **La sortie comme donnée.** `--json` affiche `joinVersion`, `label`, `as`, `driven`, `change`, `gate`, `commitment` (`appliedToTheMachine` vaut `false` : le CLI n'applique rien, le second script le
  fait), le `kit` pour un runner (`format`, `runnerVersion`, `tokenVariable` et le `script`), `machineNeeds` pour un runner (chaque outil avec son `install`, et `profiles` ou `unverified` quand il en
  a), les `limits` (`unit`, `dropIn`, les `directives`, l'`order` des trois commandes, `chained` (les mêmes trois sur une ligne) et le `script` ; seulement des `directives` vides quand l'engagement ne
  porte ni plafond ni priorité, et alors il n'y a pas de script) ou la `declaration` pour un exécuteur, les `notes` (retirer un runner avant de rendre le dépôt public, et les étapes pour en retirer un
  qui reste enregistré), et `written`. Un refus affiche `refused` et sa `reason` (`reserved-label` pour un label de GitHub, `unsupported-platform` pour un Mac ou une machine Windows). Pour garder les
  deux scripts dans des fichiers : `sf ci machine join build-box --as runner --dry-run --json | jq -r .kit.script > kit.sh` et
  `sf ci machine join build-box --as runner --dry-run --json | jq -r .limits.script > limits.sh`.
- **Un agent délégué ne l'exécute jamais pour de vrai.** Le hook de garde refuse `join` à un agent délégué, et `--dry-run` et `--help` restent permis : c'est ainsi que l'agent vous montre ce que vous
  lanceriez.

```bash
sf ci machine join build-box --as runner --dry-run
```

```text
build-box joins the CI as a self-hosted runner of this repository
  driven as  an executor (the default: it is not stated) -> a self-hosted runner
  linux x64, not trusted, self-hosted runner, 2 cores at most, 2.5 GB memory at most, 24 GB disk at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority, no job above a load of 0.43 per core, protects blog (under 800 ms)

No kind of work runs somewhere else because of it.

The pull-request-ready check is not placed on build-box, so the gate does not change: it reads AI testing / Local CI, published by ai-status once the project's own suite is green.

The kit registers build-box as a self-hosted runner. This command runs nothing on the machine, connects to nothing and never sees the registration token.
  1. Save the script below on the machine, and read it. Only its first values (the label, the repository, the system) are the machine's: the rest is the same for every machine.
  2. Get a registration token for the repository (Settings, Actions, Runners, New self-hosted runner: it expires after one hour), and put it in SF_RUNNER_TOKEN in the shell of the machine
     (bash or zsh: read -rs SF_RUNNER_TOKEN, then export SF_RUNNER_TOKEN). It is never an argument of this command, and nothing here asks for it, reads it or prints it.
  3. Run it there as an ordinary user, never as root: sh <the file>. It downloads the pinned runner release, checks its checksum before it unpacks it, and registers the runner.
The kit uses no sudo and installs no service: it names the commands, and the ones that need administrator rights are yours.
What the machine needs for the jobs that the workflow puts on it (GitHub-hosted runners ship all of it), with the commands of Debian and Ubuntu:
  - Docker, usable by the user the runner runs as: sudo apt-get install -y docker.io, sudo usermod -aG docker <user of the runner>, then restart the runner service
  - psql, the PostgreSQL client (api and monorepo projects): sudo apt-get install -y postgresql-client
  - the browsers of Playwright (monorepo and web projects): without passwordless sudo, run sudo npx playwright install-deps once, then npx playwright install as the runner user. Not verified on a real machine.
  Membership of the docker group gives root on the machine. The jobs run as that user.
  The commitment job of the workflow checks Docker, and what else a command can, before the heavy jobs.
The caps and the priority of the commitment are applied to the service of the runner by a second script, after the kit, that you read and run with sudo on the machine. The three commands go in this order (the kit ends with them too):
  a. sudo ./svc.sh install   (installs the service and enables it; it does not start it)
  b. sudo sh <the limits script>   (writes a systemd drop-in for that service: /etc/systemd/system/<the service>.d/saasfoundry-limits.conf; no token, nothing from the network)
  c. sudo ./svc.sh start   (the service starts with the limits in place)
In one line, so that c never runs when b failed (typed one by one, a failure of b does not stop c): sudo ./svc.sh install && sudo sh <the limits script> && sudo ./svc.sh start
What b writes for build-box:
  CPUQuota=200%  (at most this much CPU time, 100% being one core)
  MemoryMax=2560M  (the processes of the service are killed by the kernel past this memory)
  MemorySwapMax=0  (no swap)
  OOMPolicy=continue  (a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job)
  TasksMax=4096  (at most this many processes and threads)
  Nice=19  (lowest scheduling priority)
  CPUWeight=1  (the lowest share of the CPU when the machine is busy (the default is 100))
  IOSchedulingClass=idle  (disk access only when nothing else asks for it)
If b is never run, the service is not limited: it takes jobs without the caps whenever somebody starts it, and at the next boot of the machine, because step a enabled it. sf ci machine verify build-box reads what the service really has and says the difference.
The windows, the load and the disk are checked by the workflow that sf ci generate writes, before a heavy job starts. A container that a job starts runs outside the cgroup of the service, so the limits do not hold it (the workflow holds its PostgreSQL container to half of the caps).
Nothing is registered by this command: until the kit has run, a job placed on build-box waits for a runner that is not there.
Remove this runner BEFORE you make the repository public: a runner left registered on a public repository runs the code of the pull requests of any fork. The kit ends with the steps to remove it (./config.sh remove, with a removal token that GitHub gives).

-----8<----- the kit
(the script, about 140 lines, is printed here)
-----8<----- end of the kit

-----8<----- the limits script (a second file: read it, then run it with sudo between ./svc.sh install and ./svc.sh start)
(the limits script, about 110 lines, is printed here)
-----8<----- end of the limits script

Writes via: runner for this machine in ci.resources.machines of .saasfoundry.json, and nothing else of it.
```

Avec `--as executor`, rien n'est produit, et la commande dit ce que vous déclarez dans l'exécuteur : la machine sous le même label, avec la façon de la joindre gardée dans la configuration propre de
l'exécuteur ou dans votre configuration SSH (une adresse, un utilisateur et une clé n'entrent jamais dans ce dépôt) ; l'engagement qu'il lit dans `sf ci resources list --json` ; et l'adresse de chaque
site protégé, qui reste dans le clone.

## Vérifier les limites d'un runner

```bash
sf ci machine verify <label> [--ssh <alias>] [--yes] [--dry-run] [--json]
```

`verify` répond à une seule question, en lecture seule : les limites de l'engagement sont-elles appliquées au service du runner ? Il se connecte à la machine en SSH avec votre consentement, lance une
liste fermée de commandes qui ne font que lire (le même transport, le même consentement et le même traitement de ce que la machine répond que [`analyze`](#analyser-une-machine)), compare ce que le
service a avec les limites que l'engagement donne ([Rejoindre la CI](#rejoindre-la-ci)), et dit **appliquées**, ou la différence exacte. Il n'installe, n'écrit, ne démarre et n'arrête rien sur la
machine, et ne garde rien dans le clone : ni l'alias, ni le résultat.

- **Ce qu'il lit.** Si la machine utilise la hiérarchie cgroup unifiée (`test -e /sys/fs/cgroup/cgroup.controllers`), la version de systemd, les services de runner (`ls -d` sur
  `/etc/systemd/system/actions.runner.*.service`), les drop-ins que ce CLI écrit, ce que systemd tient pour ces services (`systemctl show`, avec les seules propriétés des limites, `OOMPolicy` et
  `Result`), pour un service qui tourne, les fichiers par lesquels le noyau les applique (`cpu.max`, `memory.max`, `memory.swap.max`, `pids.max` et `cpu.weight` de son cgroup) et les processus nommés
  `Runner.Listener` (`ps -ww -C Runner.Listener -o pid=,ni=,cgroup=` : un numéro, une priorité (nice) et un cgroup, jamais un argument et jamais un autre processus). Il montre chaque commande avant
  d'en lancer une.
- **Quel service.** Celui dont le nom est le nom que le runner donne à son service : `actions.runner.<propriétaire>-<dépôt>.<label>.service`, construit depuis le remote de push de ce clone (qui doit
  être un dépôt github.com : tout autre est refusé avec la sortie `2`, et un nom que le runner couperait aussi, avec la sortie `1`). GitHub ne distingue pas un propriétaire ou un dépôt par la casse de
  son nom (`Acme/App` et `acme/app` sont un seul dépôt), et le service garde la casse avec laquelle le runner a été enregistré : l'orthographe exacte est cherchée d'abord et, quand la machine n'en a
  aucune, l'unique service qui n'en diffère que par la casse de ses lettres (le rapport nomme le service comme la machine le tient). Plusieurs qui ne diffèrent que par la casse, et aucun exactement,
  sont une différence : rien ne dit lequel est celui de ce dépôt. Le script des limites suit la même règle pour le nom qu'il lit dans le fichier `.service` du dossier du runner. Un runner du même
  label pour un **autre** dépôt (le même label, un autre `<propriétaire>-<dépôt>`) est un homonyme : il est listé à titre d'information, jamais vérifié et jamais pris pour la réponse, dans un sens
  comme dans l'autre.
- **Ce qu'il compare.** Les directives de l'engagement, chacune dans l'unité (systemd) et, pour celles qui sont des limites de cgroup, dans le noyau. **Une valeur qu'il n'a pas lue, ou pas comprise,
  n'est jamais appliquée** : c'est une différence. Un service installé et jamais démarré est rapporté comme non chargé, avec ce que son fichier de drop-in contient. `Nice` est lu sur le
  `Runner.Listener` en marche du service, pas dans l'unité : systemd applique `Nice` et la classe d'E/S au démarrage du service, de sorte qu'un service démarré puis seulement rechargé montre encore la
  nouvelle valeur dans son unité et tourne avec l'ancienne. Un listener qui porte une autre priorité, ou qu'on ne trouve pas, est une différence qui demande un redémarrage. La classe d'E/S n'a pas de
  lecture qui ne nomme aucun processus (le noyau n'a pas de fichier pour elle) : le même fichier de limites l'écrit au même moment que `Nice`, donc elle est tenue pour appliquée quand la priorité
  l'est. Le rapport le dit, dans son texte et avec `inferred` dans le JSON, et ne dit rien de la priorité quand l'engagement ne demande pas de basse priorité. `OOMPolicy` est lu dans systemd et doit
  être `continue`. Un systemd antérieur à 243 n'a pas d'`OOMPolicy` : un job qui dépasse le plafond de mémoire arrête tout le service quoi que dise le fichier de limites, ce qui est une différence à
  part (`oom-version`), et le script des limites ne peut pas la corriger (mettre systemd à jour, ou prêter la machine par un exécuteur). Un service en échec avec `Result=oom-kill` est rapporté comme
  arrêté parce qu'un job a dépassé le plafond de mémoire, avec le démarrage à relancer (et les limites d'abord quand la politique n'est pas `continue`). Un service installé et jamais démarré n'est pas
  chargé : le démarrage seul est ce qui reste uniquement quand son fichier de limites est celui de l'engagement, et le script des limites passe d'abord, enchaîné au démarrage, quand ce fichier est
  absent ou périmé.
- **Ce qu'il ne lit pas.** Les conteneurs qu'un job démarre tournent hors du cgroup du service, et les limites ne les tiennent pas : ils ne sont pas lus, et le rapport le dit. Les fenêtres, la charge
  et le disque sont vérifiés par le workflow au démarrage d'un job, pas par la machine. Un `Runner.Listener` qui est dans le cgroup d'aucun service de runner n'est tenu par aucune de ces limites, et
  `ps` le voit : il peut avoir été lancé à la main (`./run.sh`), tourner dans un conteneur (l'hôte voit les processus de ses conteneurs, dans le cgroup du conteneur), ou être le runner d'un autre
  projet. Le rapport nomme les trois, parce que la machine ne dit pas lequel c'est. C'est une différence, et le script des limites ne la corrige pas : si c'est le runner de cette machine, arrêtez-le
  et ne lancez le runner que comme service. `ps` ne voit que ce que la session voit : un runner sous un autre nom de processus, ou que le compte de la session n'a pas le droit de voir (une machine
  peut cacher les processus des autres), n'est pas vu, et ce n'est pas une vérification qu'aucun ne tourne. Plus de 64 processus `Runner.Listener` ne sont pas lus, et c'est aussi une différence, pas
  une liste coupée.
- **Votre consentement vient d'abord, et il est donné à la commande.** Sans `--yes`, elle affiche les commandes exactes qu'elle lancerait, ne se connecte à rien et sort avec `2` ; à un terminal, elle
  demande à la place. `--json` ne demande jamais. `--dry-run` affiche les commandes et ne se connecte à rien, quoi qu'on passe d'autre, et n'a besoin d'aucun alias. L'alias est celui que vous passez
  avec `--ssh`, ou celui que `analyze` a gardé dans le clone pour ce label, et il n'est jamais affiché. Un agent de code vous montre les commandes et ne passe `--yes` que sur votre réponse ; le hook
  de garde refuse un vrai lancement à un agent délégué (`ci-machine-verify`), et `--dry-run` et `--help` restent permis.
- **Elle dit non avant de se connecter** pour ce qui n'a rien à vérifier : un Mac ou une machine Windows, une machine qu'un exécuteur pilote, une machine que personne n'a enregistrée, et un remote de
  push qui n'est pas un dépôt github.com (sortie `2`, aussi avec `--dry-run`, puisque le service ne peut pas être nommé), et un engagement sans plafond ni priorité (sortie `0` : l'engagement ne
  demande aucune limite sur le service, donc il n'y a rien à vérifier et rien n'a été contacté ; un fichier de limites écrit plus tôt, sous un engagement qui avait un plafond ou une priorité, peut
  encore limiter le service, et le rapport dit comment le retirer : supprimer `/etc/systemd/system/<service>.d/saasfoundry-limits.conf`, puis `sudo systemctl daemon-reload`, et redémarrer le service).
- **Codes de sortie.** `0` quand les limites sont appliquées, quand il n'y a rien à vérifier, pour un essai à blanc et pour un « non » à l'invite ; `2` quand elles ne sont pas appliquées (la
  différence est affichée d'abord), quand aucun consentement n'a été donné et quand la machine ne peut pas être vérifiée par construction ; `1` quand la commande ne peut pas être menée comme donnée
  (un alias ou une option qui ne tient pas, un service de runner dont le nom serait coupé par le runner, une machine injoignable ou illisible, une session terminée trop tôt).
- **La sortie comme donnée.** `--json` affiche `verifyVersion`, `label`, `unit` (le service vérifié, avec le nom que la machine lui donne), `status`, `systemd`, les directives `expected`, `inferred`
  (les directives déduites et non lues : `["IOSchedulingClass"]` quand l'engagement demande une basse priorité, une liste vide sinon), les `units` avec leur état, les `homonyms` (les services du même
  label pour un autre dépôt), les `differences` (chacune avec son `id`, `unit`, `expected` et `found`) et les `steps` : les commandes qui mettent les limites en vigueur, dans l'ordre où elles
  s'exécutent, et aucune quand elles sont appliquées ou quand ce qui diffère n'est pas corrigé par le script des limites (un runner hors de tout service, une machine sans cgroup v2, un systemd
  antérieur à 243).

```bash
sf ci machine verify build-box --ssh builder --yes
```

Quand les limites sont appliquées :

```text
The limits of the commitment of build-box are in effect on its runner service (systemd 255).
  actions.runner.example-project.build-box.service: active (running). The service holds these (systemd, and the kernel for the ones that are cgroup limits):
  CPUQuota=200%  (at most this much CPU time, 100% being one core)
  MemoryMax=4096M  (the processes of the service are killed by the kernel past this memory)
  MemorySwapMax=0  (no swap)
  OOMPolicy=continue  (a job past the memory cap is killed alone, with exit code 137; the service stays up and takes the next job)
  TasksMax=4096  (at most this many processes and threads)
  Nice=19  (lowest scheduling priority)
  CPUWeight=1  (the lowest share of the CPU when the machine is busy (the default is 100))
  IOSchedulingClass=idle  (disk access only when nothing else asks for it)
The niceness is read from the running Runner.Listener of the service, because systemd applies Nice and the I/O class when the service starts and the unit alone cannot say what runs. The I/O class has no reading that names no process: it is inferred, and not read, from the niceness (the same limits file sets both at the same moment), so it holds when the niceness does. Restart the service after any change to the limits.
Not covered, and not read: a container that a job starts runs under the Docker daemon, outside the cgroup of this service, so these limits do not hold it. The windows, the load and the disk are checked by the workflow, when a job starts.
Nothing was changed on the machine, and nothing was kept in this clone.
```

Quand le service a démarré avant que le script des limites tourne, `verify` sort avec `2` et dit ce qui diffère et ce qui y remédie (la ligne `[error]` va sur le flux d'erreur) :

```text
The limits of the commitment of build-box are NOT in effect on its runner service. What differs:
  - cpu of actions.runner.example-project.build-box.service: the commitment says 200% (2 cores); found no limit (systemd)
  - memory of actions.runner.example-project.build-box.service: the commitment says 4096 MiB; found no limit (systemd)
  - swap of actions.runner.example-project.build-box.service: the commitment says no swap (0); found no limit (systemd)
  - oom of actions.runner.example-project.build-box.service: the commitment says continue (a job past the memory cap is killed alone, and the service stays up); found stop (systemd): a job past the memory cap would stop the whole service until somebody starts it again by hand
  - tasks of actions.runner.example-project.build-box.service: the commitment says 4096; found 4915 (systemd)
  - nice of actions.runner.example-project.build-box.service: the commitment says 19; found 0 (systemd)
  - weight of actions.runner.example-project.build-box.service: the commitment says 1; found no limit (systemd)
  - io of actions.runner.example-project.build-box.service: the commitment says idle; found not idle (systemd)
  - cpu-kernel of actions.runner.example-project.build-box.service: the commitment says 200% (2 cores); found no limit (kernel)
  - memory-kernel of actions.runner.example-project.build-box.service: the commitment says 4096 MiB; found no limit (kernel)
  - swap-kernel of actions.runner.example-project.build-box.service: the commitment says no swap (0); found no limit (kernel)
  - tasks-kernel of actions.runner.example-project.build-box.service: the commitment says 4096; found 4915 (kernel)
  - nice-kernel of actions.runner.example-project.build-box.service: the commitment says 19; found 0 (kernel: the running Runner.Listener of the service, which started before the limits were written): restart the service
  - weight-kernel of actions.runner.example-project.build-box.service: the commitment says 1; found 100 (kernel)

To put them in effect, on the machine, from the folder of the runner (sf ci machine join build-box --as runner --dry-run prints the limits script again), in this order:
  sudo ./svc.sh stop       (the script refuses to write under a service that runs, starts or stops: it already took jobs)
  sudo sh <the limits script> && sudo ./svc.sh start       (&& so that start never runs after a script that failed)
then run sf ci machine verify build-box again.
Nothing was changed on the machine, and nothing was kept in this clone.
```

Corrigez-le avec les étapes qu'il affiche, dans cet ordre : `sudo ./svc.sh stop`, puis `sudo sh <the limits script> && sudo ./svc.sh start`, puis relancez `verify`.
`sf ci machine join build-box --as runner --dry-run` affiche de nouveau le script. Quand le service est arrêté et ne tient aucune limite, les limites passent **avant** le démarrage : `verify` le dit
et donne d'abord le script, jamais le démarrage seul. Quand il est arrêté et que ses limites sont en place (après qu'un job a dépassé le plafond de mémoire, par exemple : `failed (failed)` avec
`Result=oom-kill`), il n'affiche que le démarrage.

## Retirer une machine

```bash
sf ci machine remove <label> [--move <kind=resource>]... [--yes] [--dry-run] [--json]
```

`remove` retire une machine que vous prêtez de `ci.resources.machines`, et déplace avec elle tout ce que `.saasfoundry.json` contient qui la nomme. C'est l'autre moitié de
[`commit`](#enregistrer-ce-que-vous-pretez), avec les mêmes garanties : il montre avant d'écrire, et il n'écrit rien que vous n'ayez validé.

- **Il résout le placement avec la machine et sans elle, sorte par sorte.** L'aperçu donne, pour chaque sorte de travail, où elle tourne maintenant et où elle tourne une fois la machine partie, et
  pourquoi (le placement par défaut, une ressource que vous avez choisie, une contrainte). Seule une sorte qui tournait sur la machine bouge, et elle va où les règles du [placement](#placement) le
  disent. Une sorte part aussi avec la machine quand `ci.placement` l'y enregistre, même si elle ne tourne nulle part pour l'instant (un Mac enregistré comme runner auto-hébergé ne prend aucun
  travail, et un contrôle qui a besoin de secrets ne tourne nulle part sur une machine qui n'est pas de confiance) : la sorte qui nomme la machine est la sorte qui part. Toute autre sorte reste
  exactement où elle est, et la commande l'y enregistre quand les règles seules la déplaceraient : retirer une machine ne déplace jamais un travail qui n'y était pas. Une sorte peut tourner sur une
  machine sans que rien ne soit enregistré pour elle, parce qu'une contrainte l'y a mise (les secrets demandent une machine de confiance) ; l'aperçu montre celle-là aussi. Une politique qui reste
  (elle n'est pas fixée sur la machine) place encore une sorte qui part avec la machine : là où `sf ci policy set` la mettrait, le déplacement d'une contrainte compris, et le défaut de sa sorte
  seulement quand la politique ne lui donne rien.
- **Une sorte sans nulle part où tourner est nommée en premier.** Quand les contraintes ne laissent aucune ressource à une sorte qui tournait sur la machine (les suites de nuit qui ont besoin de
  secrets, quand la machine est la seule de confiance ; une sorte liée à une plateforme qu'aucune autre ressource n'a), l'aperçu commence par elle, avant toute question : la sorte, pourquoi, les
  ressources que les contraintes acceptent pour elle (les machines qui restent, GitHub, cet ordinateur) et la commande qui en nomme une. Quand aucune ne l'accepte, la commande dit pourquoi et ce qu'il
  faut changer dans le manifeste, puis s'arrête (sortie `2`).
- **Une sorte qui n'avait nulle part où tourner avant est dite, et n'arrête rien.** Une sorte qui n'avait aucune ressource avant le retrait et n'en a aucune après (un contrôle qui a besoin d'une
  machine Windows que personne n'a prêtée) est nommée aussi, sous `Still nowhere to run`, avec pourquoi et quoi déclarer, et sa ligne dit `nowhere to run, as before`. Cet état existait avant : le
  retrait ne refuse donc pas pour lui, car une machine que rien ne peut remplacer doit rester retirable. Seule une sorte que le retrait lui-même laisse sans place l'arrête. Quand une ressource
  prendrait une telle sorte (cet ordinateur, pour un contrôle qui a besoin de secrets quand aucune machine n'est de confiance), l'aperçu nomme les ressources que les contraintes acceptent et la
  commande `--move`, comme pour une sorte que le retrait laisse sans place ; il ne dit que rien ne peut la prendre que quand aucune ressource ne le ferait.
- **`--move <kind>=<resource>` est la façon de la placer.** La sorte est `agentTests`, `prReady`, `nightly` ou `release` ; la ressource est `github`, `local` ou le label d'une machine qui reste. Elle
  est contrôlée par les mêmes contraintes : une ressource qu'elles refusent, ou qui n'est pas déclarée une fois la machine partie, sort avec `2` avec la raison et ce qui est accepté ; une sorte qui ne
  tournait pas sur la machine sort avec `1`. Répétez l'option pour plusieurs sortes. `--yes` ne place jamais une sorte qui n'a nulle part où tourner : la commande sort avec `2`, avec ou sans lui, tant
  que vous n'avez pas dit où elle va.
- **Rien n'est écrit sans votre validation.** `--yes`, ou une réponse à un terminal (la question vaut non par défaut, et un non sort avec `0` et `Nothing written.`). Sans terminal, ou avec `--json`,
  et sans `--yes`, la commande affiche le retrait et sort avec `2`. `--dry-run` montre la même chose et n'écrit jamais. Un mot après le label, ou après `--`, est refusé (sortie `1`).
- **Un seul changement.** La machine quitte la liste, la ressource de la politique (`ci.policy.resource`) et les sortes enregistrées sur elle (`ci.placement`) bougent, et un débordement qui la nomme
  (`ci.overflow`) disparaît, puisque rien ne peut déborder vers une machine qui n'est plus là : le tout en une écriture, sous le verrou du manifeste que toutes les autres commandes utilisent.
  L'écriture est refusée (sortie `1`) quand le bloc `ci` a changé depuis l'aperçu, et ce qui a été écrit est relu par les lecteurs du bloc. Les autres machines, GitHub, cet ordinateur et toute autre
  clé restent comme elles étaient. L'aperçu se termine par la liste de chaque clé de `ci` que l'écriture ajoute, change ou retire, calculée à partir du bloc avant et après, et rien d'autre du fichier
  ne change.
- **Le projet qu'il laisse doit pouvoir encore générer.** Le bloc écrit est relu avant de l'être, et il ne doit porter aucun problème qu'il ne portait pas, y compris là où le placement se tient face
  aux contraintes : c'est ce qui arrête [`sf ci generate`](#ce-que-la-generation-refuse-et-ce-qu-elle-ecrit). Une politique qui reste et ne donne plus le placement enregistré (fixée sur GitHub, et les
  suites de nuit que vous avez mises sur cet ordinateur parce que la seule machine de confiance est partie) est abandonnée, et l'aperçu le dit : chaque sorte reste placée comme `ci.placement`
  l'enregistre, et `sf ci policy set` choisit de nouveau une ressource. Et `sf ci generate` doit planifier le projet aussi bien qu'il le planifiait avant : un refus qu'il ne faisait pas avant est un
  refus du retrait (sortie `2`, qui nomme la clé refusée, et `--move` pour placer la sorte ailleurs). Un refus à la clé d'une sorte qui a désormais une place se distingue par ses mots : un ancien
  refus à cette clé ne tient pas lieu d'un nouveau refus pour une autre raison. **Un travail qui ne tournait pas sur la machine reste où le workflow le fait tourner** : quand abandonner la politique
  (ou enregistrer une sorte) déplacerait une telle sorte dans le workflow généré, de cet ordinateur vers GitHub par exemple (une sorte enregistrée comme cet ordinateur se lit comme « personne n'a
  choisi » dès qu'aucune politique ne la soutient), le retrait est refusé (sortie `2`, raison `generation`), en nommant la sorte et ce qui règle le cas : le `--move` qui garde la politique, ou d'abord
  `sf ci policy set fixed <resource>`. Un débordement qui reste et s'applique désormais à une sorte passée sur cet ordinateur est dit en une ligne.
- **Ce que ce clone gardait de la machine part avec elle.** Son alias SSH, les adresses de ses sites protégés et le résumé de sa dernière analyse vivent dans le répertoire Git du clone
  ([Analyser une machine](#analyser-une-machine)). Ils sont retirés après l'écriture du manifeste, et l'aperçu et `--json` disent quelles sortes de faits partent, jamais leurs valeurs. Une machine que
  le manifeste ne nomme plus mais dont le clone garde encore des faits est nettoyée de la même façon, après la même validation ; si ce nettoyage échoue après l'écriture du manifeste, la commande le
  dit (sortie `1`) et une seconde exécution retire ce qui reste.
- **Il ne lance rien sur la machine ni sur GitHub.** Il ne fait aucun appel SSH et aucune requête à GitHub, et il ne tient aucun jeton. Un runner reste enregistré auprès du dépôt, et continue de
  prendre les jobs qui nomment son label, jusqu'à ce que vous le retiriez : la commande affiche donc les étapes, construites à partir du label et du dépôt vers lequel le clone pousse : arrêter et
  désinstaller le service, retirer l'unique fichier du script des limites, `./config.sh remove` (il demande un jeton de retrait, que vous collez là où il le demande et que vous ne mettez jamais sur
  une ligne de commande), ou **Force remove this runner** sur GitHub pour une machine injoignable. Pour une machine qu'un exécuteur pilote, elle dit de la retirer aussi de la configuration propre de
  l'exécuteur.
- **Un workflow qui nomme encore le label est signalé.** Quand un workflow envoie encore un job au label de la machine, ce job attend pour toujours un runner qui n'est plus là. La commande lit chaque
  fichier `.yml` et `.yaml` des dossiers de workflows (`.github/workflows`, et ceux de chaque dépôt d'un multirepo), pas seulement celui que `sf ci generate` écrit, et cherche le label là où un job
  choisit son runner (les valeurs de `runs-on`, une clé de la matrice qu'elles lisent, et les valeurs `RUNS_ON_*` du workflow généré), sans tenir compte de la casse : le nom d'un job ou d'une étape
  n'est pas un runner, ni une ligne de commentaire. Elle lit au plus cent fichiers d'un dossier et un mébioctet de chacun, ne suit jamais un lien, et dit ce qu'elle n'a pas pu lire (un lien, un
  fichier qui n'est pas un fichier ordinaire, un fichier de plus d'un mébioctet, un dossier que le système refuse) et quelle limite elle a dépassée, sans jamais afficher ce qu'un fichier contient.
  Elle nomme le fichier. Pour le workflow que `sf ci generate` écrit, elle dit de lancer [`sf ci generate`](#ce-que-la-generation-refuse-et-ce-qu-elle-ecrit) une fois la machine retirée :
  `sf ci generate` écrit tout de suite, et `sf ci generate --dry-run` est ce qui montre d'abord ce qui change. Pour tout autre workflow, elle dit de le modifier à la main : `sf ci generate` ne réécrit
  que le fichier qu'il génère (`--json` dit lequel avec `generated`).
- **Un bloc `ci` qui n'est pas valide n'est jamais écrit.** Un bloc qui signale un problème arrête la commande (sortie `2`) : corrigez-le, puis relancez-la. Une machine que personne n'a enregistrée,
  et dont le clone ne garde rien, sort aussi avec `2`, et son label n'est pas répété.

```bash
sf ci machine remove build-box --dry-run
```

Le projet de l'exemple prête une machine, `build-box`, qui est de confiance, fait tourner chaque sorte de travail (`sf ci policy set fixed build-box`), et dont les suites de nuit ont besoin de
secrets. La retirer ne laisse aucun endroit où faire tourner les suites de nuit, puisque GitHub n'est pas de confiance : la commande le dit donc d'abord, propose la seule ressource que les contraintes
acceptent (cet ordinateur), n'écrit rien et sort avec `2` :

```text
Once build-box is gone, this kind of work has nowhere to run:
  nightly full suites (it ran on build-box): secrets-trusted: this work needs secrets, and GitHub is not trusted (ci.resources.github.trusted is not true); no declared resource is trusted
    the constraints accept: local
Name where it goes, for example: sf ci machine remove build-box --move nightly=local (it shows the result again, and writes nothing until you validate it).

Machine build-box: remove
  linux x64, trusted, self-hosted runner, 2 cores at most, 4 GB memory at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority

Where each kind of work runs, before and after:
  agent tests while coding  build-box  -> local (default: as before the placement existed)
  pull-request-ready check  build-box  -> local (default: as before the placement existed)
  nightly full suites       build-box  -> none (nowhere to run)
  release builds            build-box  -> github (default: as before the placement existed)

Named in .saasfoundry.json besides its own entry, and what becomes of it:
  ci.policy.resource       fixed on build-box -> fixed, no resource chosen (each kind is recorded in ci.placement)
  ci.placement.agentTests  build-box -> local
  ci.placement.prReady     build-box -> local
  ci.placement.nightly     build-box -> not recorded (nowhere to run until --move names one of: local)
  ci.placement.release     build-box -> github

Would be removed from this clone too (in its Git directory, never in the manifest): its SSH alias, the address of 1 protected site, the summary of its last analysis. Their values are not shown.

.github/workflows/test.yml still names the label build-box: a job that asks for it waits for ever for a runner that is not there. Run sf ci generate once the machine is removed (sf ci generate --dry-run shows what changes first).

This command removes nothing on the machine and nothing on GitHub: it makes no SSH call, no request to GitHub, and it holds no token.
build-box is registered as a self-hosted runner of the repository: it stays registered, and keeps taking the jobs that name the label build-box, until it is removed.
To remove a runner, on the machine, in the folder actions-runner-build-box of the home folder of the user who ran the kit:
  - if its service was installed: sudo ./svc.sh stop, then sudo ./svc.sh uninstall. If you ran the limits script, also remove its one file, /etc/systemd/system/actions.runner.example-project.build-box.service.d/saasfoundry-limits.conf (not the folder around it, which may hold other drop-ins), then run sudo systemctl daemon-reload;
  - then ./config.sh remove: it asks for a removal token, which you paste there and never put on a command line. GitHub gives it under Settings, Actions, Runners, the runner, Remove (it expires);
  - the same page has Force remove this runner for a machine that cannot be reached.
```

Dites où elle va, et validez :

```bash
sf ci machine remove build-box --move nightly=local --yes
```

```text
Machine build-box: remove
  linux x64, trusted, self-hosted runner, 2 cores at most, 4 GB memory at most, only mon-fri 20:00-07:00 (Europe/Paris), low priority

Where each kind of work runs, before and after:
  agent tests while coding  build-box  -> local (default: as before the placement existed)
  pull-request-ready check  build-box  -> local (default: as before the placement existed)
  nightly full suites       build-box  -> local (your choice, --move nightly=local)
  release builds            build-box  -> github (default: as before the placement existed)

Named in .saasfoundry.json besides its own entry, and what becomes of it:
  ci.policy.resource       fixed on build-box -> fixed, no resource chosen (each kind is recorded in ci.placement)
  ci.placement.agentTests  build-box -> local
  ci.placement.prReady     build-box -> local
  ci.placement.nightly     build-box -> local
  ci.placement.release     build-box -> github

Will be removed from this clone too (in its Git directory, never in the manifest): its SSH alias, the address of 1 protected site, the summary of its last analysis. Their values are not shown.

.github/workflows/test.yml still names the label build-box: a job that asks for it waits for ever for a runner that is not there. Run sf ci generate once the machine is removed (sf ci generate --dry-run shows what changes first).

This command removes nothing on the machine and nothing on GitHub: it makes no SSH call, no request to GitHub, and it holds no token.
build-box is registered as a self-hosted runner of the repository: it stays registered, and keeps taking the jobs that name the label build-box, until it is removed.
To remove a runner, on the machine, in the folder actions-runner-build-box of the home folder of the user who ran the kit:
  - if its service was installed: sudo ./svc.sh stop, then sudo ./svc.sh uninstall. If you ran the limits script, also remove its one file, /etc/systemd/system/actions.runner.example-project.build-box.service.d/saasfoundry-limits.conf (not the folder around it, which may hold other drop-ins), then run sudo systemctl daemon-reload;
  - then ./config.sh remove: it asks for a removal token, which you paste there and never put on a command line. GitHub gives it under Settings, Actions, Runners, the runner, Remove (it expires);
  - the same page has Force remove this runner for a machine that cannot be reached.

Writes in .saasfoundry.json, in one change; these are all the keys of ci it adds, changes or removes, and nothing else of the file changes:
  ci.resources.machines[build-box]  removed
  ci.policy.resource                removed (was build-box)
  ci.placement.agentTests           build-box -> local
  ci.placement.prReady              build-box -> local
  ci.placement.nightly              build-box -> local
  ci.placement.release              build-box -> github
Removed from .saasfoundry.json: the machine build-box and what named it. It reads back as shown.
Removed from this clone: what it kept of build-box.
.github/workflows/test.yml still names build-box: run sf ci generate (sf ci generate --dry-run shows what changes first).
sf ci placement shows where each kind of work runs now; what is left on the machine and on GitHub is yours (the steps are above).
```

`--json` affiche la même chose sous forme d'objet versionné (`removalVersion`) : la machine, pour chaque sorte où elle tourne avant et après, si elle est déplacée, placée par `--move`, `unplaced` (le
retrait la laisse sans place) ou `stillUnplaced` (elle n'en avait pas avant), et ce que les contraintes acceptent et refusent pour elle, les endroits qui nomment la machine, la politique abandonnée
(`policyDropped`), le débordement qui s'applique désormais à une sorte déplacée (`overflow`), chaque clé de `ci` qui est écrite (`writes`), ce qui change dans l'ordre de repli, les faits que ce clone
garde sous forme de catégories et de nombres, les workflows qui nomment encore le label, ceux qui n'ont pas pu être lus (`workflowsUnread`) et la limite dépassée (`workflowsIncomplete`), les étapes
qui vous restent, et `written`. Un refus dit `refused` et l'une des raisons stables `no-machine`, `unplaced`, `no-resource`, `move-refused`, `generation` ou `unvalidated`.

## Rapport d'usage

`sf ci report` dit, pour un mois et pour chaque machine que vous prêtez, combien de CI elle a fait tourner et dans quels engagements, et, quand un exécuteur les a mesurés, si la machine les a tenus et
si un site protégé a franchi son seuil. Il ne fait que lire (le forge, le manifeste et le clone) et n'écrit rien, ni dans le projet ni sur GitHub.

```bash
sf ci report [--month [YYYY-MM]] [--json]
```

`--month` prend un mois civil en UTC, comme dans `--month 2026-11`. Sans valeur, ou sans l'option, c'est le mois courant **à ce jour**, et une exécution ultérieure en donne davantage. Une valeur qui
n'est pas `YYYY-MM`, et un mois qui n'a pas commencé, sont refusés (sortie `1`).

```text
CI usage per machine, 2026-12 (2026-12-01 to 2026-12-31, UTC, month to date at 2026-12-22 14:03Z, a later run gives more)

Hours come from the forge's job timings: 3 runs and 2 jobs read from GitHub.

Machines
  mac-mini  14 h over 1 job
            commitment: macos arm64, trusted, self-hosted runner, 4 cores at most, only mon-fri 20:00-07:00
  builder   0 s over 0 jobs
            commitment: linux, not trusted

GitHub-hosted runners (no machine you lend): 3 h over 1 job

Jobs held back by the commitment of a machine: unavailable, no job that ran on a lent machine carries the commitment gate (the step "Check the commitment of the machine" of the job CI / Commitment gate): the generated workflow has it for a runner whose commitment holds a window, a load per core or a disk limit (sf ci generate).
Executor measurements (breaches, suspensions, protected-site incidents): unavailable, no executor has recorded anything in this clone (the journal is not there).

The hours are the forge's: a machine driven by an executor (via executor, the default) shows the jobs the forge saw, not the ones the executor ran itself over SSH.
```

**Les heures viennent des durées de job du forge** : les secondes entre le `started_at` et le `completed_at` de chaque job terminé de chaque exécution de workflow, que GitHub conserve. Un job qui
traverse minuit le dernier jour du mois compte pour la part tombée dans chaque mois, si bien que deux rapports n'additionnent jamais plus que ce que le job a tourné. Chaque tentative d'une exécution
compte, parce qu'une relance est du temps passé par une machine (`re-run` dans le texte, `reruns` dans le JSON). Un job qui n'est pas terminé (en file, en attente ou en cours) ou sans durée
exploitable n'est pas compté, et le rapport dit combien. Un job va à une machine d'après les labels qu'il a demandés à son runner, jamais d'après le nom du runner, qui est souvent celui de son hôte et
n'est jamais lu :

| Les labels du job                                                   | Il est compté pour                                                                                             |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `self-hosted` et le label d'une machine déclarée                    | Cette machine (`ci.resources.machines[].label`, comparé sans tenir compte de la casse, comme le fait GitHub)   |
| pas de `self-hosted`                                                | Les runners hébergés par GitHub, sur une ligne à part : ce ne sont pas des machines que vous prêtez            |
| `self-hosted` et le label d'aucune machine déclarée, ou de deux     | Les runners auto-hébergés qu'aucune machine déclarée ne revendique, sur une ligne à part, sans nommer de label |
| aucun, ou un job que le workflow a sauté (un `if` au niveau du job) | Rien : il n'a jamais atteint un runner, donc il n'a tourné nulle part                                          |

Une machine pilotée par un exécuteur (`via: executor`, le défaut) montre les jobs que le forge a vus : ceux que l'exécuteur lance lui-même en SSH ne sont pas des jobs du forge, et le rapport le dit.

**Une lecture qui n'est pas entière le dit, et ne montre jamais un zéro.** Les exécutions et les jobs sont lus page par page, toutes les pages. GitHub renvoie au plus 1000 résultats pour une recherche
d'exécutions, donc une fenêtre qui en contient autant est coupée en deux et relue, jusqu'à une heure. Une exécution peut être relancée pendant 30 jours après son départ, donc les exécutions créées
jusqu'à 30 jours avant le mois sont listées aussi, et les jobs de l'une ne sont lus que si elle a changé depuis le début du mois ; les jobs de chaque tentative sont lus (`filter=all`). Quand une
requête échoue, que la limite de débit est atteinte, que GitHub répond dans une forme qu'il ne documente pas, ou que la lecture demanderait plus de 3000 requêtes, le rapport garde ce qu'il a lu et dit
**PARTIAL**, avec les raisons : ses chiffres sont une borne basse (`partial` et `forge.problems` dans le JSON), et le code de sortie est `0`. Quand aucune requête n'a abouti (`gh` absent ou non
connecté, pas d'accès, un remote de push qui n'est pas un dépôt GitHub), aucune heure n'est donnée : les machines affichent `unavailable`, `forge.available` vaut `false` dans le JSON, et le code de
sortie est `1`.

**Les jobs que l'engagement d'une machine a retenus.** Un runner qui s'engage sur une fenêtre, une charge par cœur ou une limite de disque reçoit, dans le workflow qu'écrit `sf ci generate`, le job
`CI / Commitment gate`, et les jobs lourds (`CI / Impact validation` et `CI / Lifecycle validation`) commencent par les deux mêmes étapes
([L'engagement d'une machine prêtée](#l-engagement-d-une-machine-pretee)). Le rapport lit ce que l'API des jobs du forge en donne, par ces noms et par rien d'autre (`src/ci/usage-report.ts`) : l'étape
`Check the commitment of the machine` s'est terminée (`success`), donc la machine a été interrogée, puis l'étape `Refuse the run` a échoué, donc la machine a dit non. C'est un **refus**. Le rapport ne
compte pas un refus comme des heures de CI (les secondes qu'un job a mises à être refusé ne sont pas la machine qui travaille pour vous) et ne le compte pas comme un test qui a échoué (le rapport ne
compte aucun échec de test) : il le liste à part, avec la machine, l'exécution, l'endroit où cela s'est produit (`gate` pour le job `CI / Commitment gate`, `job` pour un job lourd qui a relu la
fenêtre) et l'heure où il s'est terminé. Un job à qui le workflow n'a pas demandé l'avis de la machine (la vérification sautée), et une porte qui a échoué au lieu de répondre (un fuseau horaire que la
machine ne connaît pas), ne sont pas un refus : ce sont une heure de CI comme une autre. Tant qu'aucun job d'une machine prêtée ne porte la porte, les refus sont **unavailable**, jamais aucun ; dès
qu'un en porte une, une machine dont la porte a laissé passer tous les jobs affiche `0`. Une machine dont les jobs ne portent pas de porte ne dit rien de ses refus. Les noms sont ceux du modèle de
workflow, et une spécification rend ce workflow et y tient le rapport, pour que renommer une étape casse une spécification et non un rapport qui ne compte rien.

**Ce qu'ajoute un exécuteur.** Un exécuteur qui applique les engagements (FR-CIP-008) consigne ce qu'il mesure dans un journal du répertoire Git du clone, où rien n'est commité
(`.git/saasfoundry/ci-executor-events.jsonl`) : un objet JSON par ligne.

```json
{ "v": 1, "at": "2026-12-03T02:14:00Z", "machine": "mac-mini", "type": "breach", "commitment": "maxCores", "job": "unit", "action": "suspended" }
```

| Clé          | Ce qu'elle dit                                                                                                                                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`          | `1`. Une ligne d'une autre version n'est pas lue, et est comptée                                                                                                                                                                                                           |
| `at`         | Quand cela s'est produit : un instant ISO 8601 **avec sa zone** (`2026-12-03T02:14:00Z`, `2026-12-03T04:14:00+02:00`). Une date sans zone, un jour qui n'existe pas (`2026-02-30`) ou toute autre écriture rend la ligne illisible. Un événement daté du futur est signalé |
| `machine`    | Le label d'une machine de `ci.resources.machines` (quelle que soit la casse ; il s'affiche comme le projet l'orthographie). Un événement d'une autre machine n'est pas compté, et le rapport dit qu'il est laissé de côté                                                  |
| `type`       | `breach` (la machine a franchi un engagement), `suspension` (un job a été suspendu ou envoyé ailleurs) ou `incident` (un site protégé a franchi son seuil de temps de réponse)                                                                                             |
| `commitment` | Facultatif. Ce qu'un `breach` a franchi, l'un de `maxCores`, `maxMemoryGb`, `maxDiskGb`, `window`, `windows`, `load` ou `maxLoadPerCore`, compté par nom dans le rapport. Tout autre texte est montré `(withheld)`                                                         |
| `site`       | Facultatif. Le label du site protégé d'un incident, **tel que la machine le liste dans `commitment.protect`**, compté par nom : son URL reste sur l'ordinateur de l'exécuteur. Tout autre texte est montré `(withheld)`                                                    |
| `job`        | Facultatif. Le job dont parle l'événement, **sous le nom que le projet déclare** (voir plus bas). Tout autre nom est montré `a job this project does not declare`                                                                                                          |
| `action`     | Facultatif. Ce que l'exécuteur a fait : `waited`, `suspended`, `resumed`, `rescheduled`, `cancelled` ou `notified`. Tout autre mot n'est pas lu, et l'événement est montré sans action                                                                                     |
| `to`         | Facultatif, pour un job `rescheduled`. La ressource où il est allé : `github`, ou le label d'une machine du projet (il s'affiche comme le projet l'orthographie). Tout autre texte n'est pas lu : il nomme un lieu et ne le localise jamais                                |
| `kind`       | Facultatif. La sorte de travail du job : `agentTests`, `prReady`, `nightly` ou `release`. Tout autre mot n'est pas lu                                                                                                                                                      |

Le journal reste en **version 1**. `job`, `action`, `to` et `kind` y sont ajoutés, chacun facultatif, pour qu'une ligne écrite avant eux se lise comme elle l'a toujours été, et qu'un champ qu'un
lecteur ne connaît pas soit ignoré. **Un seul analyseur le lit** (`src/ci/executor-journal.ts`) : `sf ci report` compte ce qu'il rend (`readExecutorJournal` dans `src/ci/usage-read.ts`), et
`sf ci events` le dit. **Chaque ligne est une donnée hostile**, parce que qui peut écrire dans le répertoire Git du clone peut en écrire une : une ligne de plus de 16384 caractères est écartée au fil
de la lecture et jamais gardée, pas plus d'une ligne de texte n'est en mémoire à la fois (les lignes déjà lues sont retenues par une empreinte de 64 bits chacune, dans une table de taille fixe, **8
MiB** pour les 500000 lignes de la limite, quel que soit le journal), une ligne d'une autre version, une ligne qui n'est pas un événement et un événement d'une machine que le projet ne déclare pas
sont comptés et non lus (l'orthographe du journal pour une machine n'est jamais affichée), et un lien, un tube, un dossier ou un fichier qui ne peut pas être lu est un journal indisponible, dit par sa
propre raison (jamais lu à travers un lien, jamais attendu). Une dernière ligne qui n'a pas encore de fin (un exécuteur est en train de l'ajouter) n'est pas comptée, et le rapport le dit : ce n'est
pas une ligne refusée, c'est une ligne qui n'est pas encore là.

**Rien de ce qu'une ligne dit n'est affiché tel qu'elle le dit.** Un journal s'affiche sur des écrans, et aucun filtre des formes qu'une adresse peut prendre n'est jamais complet : un texte qui en
vient n'est donc affiché que s'il **est** un nom que le projet déclare lui-même, ou l'un d'un ensemble fermé, et alors sous l'orthographe du projet :

- un `commitment` est l'un des noms ci-dessus, un `site` est un label que la machine liste dans `commitment.protect`, une `machine` est une machine de `ci.resources.machines`, et un lieu où un job est
  allé (`to`) est `github` ou l'une d'elles ;
- **un `job` est un nom que le projet déclare**, et un exécuteur écrit ce nom. Les endroits qui les déclarent sont : les jobs du workflow que `sf ci generate` écrit (`CI / Impact validation`,
  `CI / Commitment gate`...), les jobs des workflows du projet (`.github/workflows/*.yml`, et ceux de chaque dépôt d'un multirepo), par le nom du job, par son id quand il n'en a pas, et tel qu'une
  pull request le montre (`<workflow> / <job>`), les jobs CI de `.molten/project.json` (`ci.jobs` : le nom, le titre, et le statut `local-<nom>` que chacun publie), et les statuts de
  `workflow.localCi.requiredStatuses`. Le nom est comparé exactement (la casse et les espaces sont ceux du projet), une fois l'espace qui l'entoure retiré ;
- ce qui n'est rien de cela est montré `(withheld)` pour un `commitment` ou un `site`, `a job this project does not declare` pour un `job`, et non précisé pour un lieu ou une sorte qui n'est pas lu.
  C'est compté dans une note (« 2 event(s) carry a job that this project does not declare: it is shown as ... »), et **jamais affiché**, dans le texte et dans le JSON de `sf ci report` et de
  `sf ci events`. Aucune forme n'est testée : un nom qui ressemble à une adresse et qui est déclaré est celui du projet, et un mot simple qui n'est pas déclaré est retenu ;
- quand aucun de ces endroits n'a pu être lu, aucun nom de job n'est affiché, et la note dit pourquoi. Quand certains n'ont pas pu l'être (un lien, un fichier de plus de 1 MiB, un JSON qui ne
  s'analyse pas), la note dit lesquels, pour qu'un job montré comme non déclaré soit su possiblement être l'un des leurs. Au-delà d'une limite (un nom de plus de 200 caractères, 5000 noms, 100
  fichiers de workflow dans un dossier), des noms sont laissés de côté, et la note dit que la liste n'est pas complète ;
- un texte affiché l'est en clair : un caractère de contrôle, une séquence d'échappement ou un forçage de sens d'écriture dans un nom du projet devient `?`, et un nom est coupé à 80 caractères.

`sf ci report` compte les breaches, suspensions et incidents par engagement et par site, et ne montre aucun job.

**Un long journal est lu par la fin.** Au plus 500000 lignes et 256 MiB sont lus, les derniers : le fichier est lu à partir de la première ligne entière que la limite laisse (la ligne qu'elle coupe
est écartée), si bien que les événements les plus récents ne sont jamais ceux qu'on laisse. Les plus anciens sont alors dits non lus, avec la date du plus ancien événement lu (`older` dans le JSON,
**PARTIAL** dans le texte), et les chiffres sont une borne basse. Une ligne qui répète exactement une ligne précédente est comptée une fois, et une note dit combien ont été laissées. Un événement daté
de plus de cinq minutes après l'horloge de la machine qui lit est signalé : `sf ci events` avertit, et `sf ci report` ne le compte pas (il n'a pas encore eu lieu) et dit combien.

Le rapport compte les événements du mois pour chaque machine. Sans journal, les mesures de l'exécuteur sont **unavailable**, ce qui est une dégradation et non une erreur (la base n'a pas besoin
d'exécuteur), et jamais zéro, puisque zéro dirait que quelqu'un surveillait. Un journal vide est un exécuteur qui a surveillé et n'a rien vu : zéro. Une ligne illisible, un événement d'une machine non
déclarée, des événements plus anciens non lus et une dernière ligne incomplète rendent les chiffres une borne basse et le rapport le dit. **SaaSFoundryAI n'écrit pas ce journal** : c'est l'interface
qu'un exécuteur doit respecter, et l'écrire est le travail de l'exécuteur.

Le JSON est versionné (`reportVersion` : 1) et est le rapport lui-même : `period`, `forge` (ce qui a été lu, `available`, `partial` et `problems`), `machines` (pour chacune : `commitment`, `via`,
`jobs`, `reruns`, `seconds`, `hours`, `skipped`, `executor`), `githubHosted`, `unclaimed`, `skipped` (`available`, et `jobs`, chacun avec `machine`, `job`, `run`, `attempt`, `at`, `url` et `stage`),
`executor` (`available`, `reason`, `partial`, `problems`, `notes`, `older` et `totals`), `partial` et `warnings`. Un chiffre inconnu y vaut `null`, et s'affiche `unavailable` dans le texte.
`reportVersion` reste à `1` : `skipped` garde son nom et gagne `stage` et `attempt` (une nouvelle exécution d'un run refusé est une nouvelle tentative, refusée ou non, et chacune est une ligne), et
`executor` gagne `notes` et `older`, qu'aucun lecteur de la version 1 ne lit.

## Événements de l'exécuteur

`sf ci events` dit ce qu'un exécuteur a enregistré sur les machines que vous prêtez, événement par événement : quelle machine, quel job, quel engagement a été franchi, ce que l'exécuteur en a fait, et
ce qui reste à faire pour vous. Il **ne fait que lire** : le journal de ce clone (celui que compte `sf ci report`, lu par le même analyseur) et le manifeste. Il n'écrit rien, n'atteint aucun réseau,
et ne dit rien à aucun exécuteur, ce qui explique qu'un agent puisse le lancer sans demander.

```bash
sf ci events [--machine <label>] [--since <date>] [--limit <n>] [--json]
```

| Option      | Ce qu'elle fait                                                                                                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--machine` | Seulement les événements de cette machine, orthographiée comme `ci.resources.machines` l'orthographie (quelle que soit la casse). Une machine que le projet ne déclare pas est refusée (sortie `1`)                       |
| `--since`   | Seulement les événements depuis un jour (minuit UTC, comme `2026-12-01`) ou depuis un instant avec sa zone (`2026-12-01T08:00:00Z`). Un jour qui n'existe pas (`2026-02-30`) ou toute autre forme est refusé (sortie `1`) |
| `--limit`   | Les événements les plus récents à montrer, un entier de 1 à 500 (20 par défaut). La commande dit combien d'anciens elle ne montre pas                                                                                     |
| `--json`    | L'objet versionné ci-dessous, avec les mêmes faits                                                                                                                                                                        |

```text
Executor events: 2 shown of 2, the most recent last

2026-12-03 02:14Z  mac-mini  breach of maxCores, job unit (agent tests while coding)
  done:   the executor rescheduled the job to github.
  The placement is unchanged: this is one job sent elsewhere, not a move of its kind. sf ci placement still says where each kind of work runs.
  to do:  Nothing to change in the manifest. To have the jobs wait for mac-mini instead, record it: sf ci machine commit mac-mini --when-busy wait.

2026-12-04 03:00Z  builder  protected site blog crossed its threshold
  done:   the journal does not say what the executor did.
  to do:  Look at the protected site blog and at what the CI ran on builder then (sf ci resources list shows what it protects).
```

**Ce qu'il dit quand il n'y a rien à lire.** Un journal qui n'est pas là donne `No executor has recorded anything here: ...`, ce qui dit qu'aucun exécuteur n'a écrit dans ce clone, et **rien de ce qui
s'est passé sur les machines que vous prêtez** : un exécuteur qui ne tient pas un tel journal n'y laisse aucune trace. C'est une dégradation et non une erreur (sortie `0`), et la commande ne dit
jamais que rien ne s'est passé. Un journal qui est là et qu'on ne peut pas lire le dit, avec sa cause (aucune permission, un lien symbolique, un dossier, un tube), et ne dit jamais qu'aucun exécuteur
n'a enregistré quoi que ce soit : `The journal is there and cannot be read: ...`. Hors d'un dépôt Git il n'y a aucun journal à lire, et la commande le dit. Un journal sans aucune ligne est un
exécuteur qui a surveillé et n'en a enregistré aucun ; **un journal dont les lignes n'ont donné aucun événement ne l'est pas** : il dit `No event could be read from the journal`, avec les raisons. Une
ligne illisible, un événement d'une machine que le projet ne déclare pas, des événements plus anciens non lus (un long journal est lu par la fin, et la date du plus ancien événement lu est donnée) et
une dernière ligne incomplète sont comptés et dits sous **PARTIAL** : la liste est alors ce qui a été lu, non tout ce qu'il y a.

**Une replanification n'est pas un déplacement.** Un événement dont l'action est `rescheduled` dit, sous lui, que le placement est inchangé. `sf ci placement` ne lit jamais le journal (une
spécification le tient : il n'importe rien qui le lise), si bien qu'un job qu'un exécuteur a envoyé ailleurs ne change jamais où tourne une sorte. La commande avertit aussi quand la cible est une
ressource que les contraintes n'acceptent pas pour la sorte (`kinds[].allowed`, et cet ordinateur n'en est jamais une), et quand l'exécuteur a replanifié **contre la déclaration** : la machine dit
`wait` (c'est le défaut), ou elle est enregistrée comme runner auto-hébergé, que GitHub met en file et qu'aucun exécuteur ne pilote. Ce qu'elle propose alors est une commande que la CLI accepte pour
cette machine, jamais une qu'elle refuse : sur une machine qui attend, `sf ci machine commit <label> --when-busy next` (ou faire suivre la déclaration à l'exécuteur), sur une machine qui dit `next`,
`--when-busy wait`, et sur un runner, où `--when-busy` est refusé, chercher ce qui a déplacé le job ou faire piloter la machine par un exécuteur (`sf ci machine join <label> --as executor`).

Le JSON est versionné (`eventsVersion` : 1) : `journal` (`available`, `reason`, `cause`, `partial`, `problems`, `notes`, `lines` et `older`), `filters` (`machine`, `since`, `limit`), `total` (les
événements qui correspondent, `null` quand le journal est indisponible) et `events` (pour chacun : `at`, `machine`, `type`, `crossed`, `job`, `action`, `to`, `kind`, `done`, `todo`,
`placementUnchanged`, `outsideAllowed`, `againstDeclaration`, `declares` et `future`). Un champ que le journal n'a pas donné, ou que cette version n'a pas pu lire, vaut `null` ; un `crossed` que le
journal a donné et qui n'est pas un engagement de l'ensemble fermé vaut `(withheld)`, et un `job` que le projet ne déclare pas vaut `a job this project does not declare`. L'orthographe qu'a le journal
d'un texte n'est jamais dans la sortie.

Codes de sortie : `0` pour toute lecture, un journal absent compris ; `1` quand la commande ne peut pas être utilisée (pas de dépôt Git, pas de `.saasfoundry.json` ou pas du JSON, une machine que le
projet ne déclare pas, un `--since` ou un `--limit` qui ne tient pas).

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

## Le garde

Le hook de garde rend la file contraignante pour un agent délégué (#1471). Hors de `sf ci queue run --`, il refuse `npm test`, `npm run test:pre-push`, `npm run test:full`, `npm run test:docker*` (pas
`npm run test:docker:list`, qui ne fait qu'afficher une voie) et `molten ci run`, et le refus nomme la forme avec file de la commande que l'agent a tapée :

```text
sf ci queue run --ticket <n> -- npm run test:pre-push
```

La même commande derrière `sf ci queue run --` est autorisée, de même que la session et le développeur dans le checkout principal. Aucune échappatoire n'est ajoutée : un agent qui ne peut pas attendre
un créneau s'arrête et le dit. Ce qui est refusé, la façon dont une ligne est lue, ce que la ligne du hook coûte à une commande ordinaire et ce que la règle ne voit pas se trouvent dans
[le hook de garde](./sf-agents.md#une-execution-complete-hors-de-la-file).

Le wrapper ne cache rien au garde. La commande qu'il lance est lue comme une commande à part entière, avec chaque règle du hook : `sf ci queue run -- gh pr merge 12`, `… -- gh pr ready 12`, un label
de nature, `ready-pr`, `--skip-local-ci` ou une variable de contournement sont refusés derrière lui comme ils le sont seuls, et `sf ci queue limit <n|default>` aussi, qui revient au développeur
([ce que la file lance](./sf-agents.md#ce-que-la-file-lance-est-lu-aussi)).

## Limites connues

- Une exécution lancée depuis l'interface MoltenTerm n'est pas comptée.
- Un `npm test` du développeur tapé hors du wrapper n'est pas compté : le garde ne le refuse qu'à un agent délégué.
- Les autres projets de la même machine ne sont pas comptés : la limite est par clone.
- La suite Jest complète du hook de pré-commit ne passe pas par la file : un commit ne doit pas attendre un agent.
- Le garde lit la commande qu'un agent a écrite, pour `npm` et `molten` : un script qui lance les suites à l'intérieur (`bash scripts/check.sh`), `npx jest` sans chemin, `pnpm test` et les scripts
  qu'il ne nomme pas (`npm run test:unit`) ne sont pas refusés.

## Dépassement distant

Quand `ci.overflow` est défini dans `.saasfoundry.json`, l'exécuteur peut envoyer les jobs de la CI locale ailleurs lorsque cet ordinateur est chargé : vers les runners du dépôt (`"to": "github"`) ou
vers une machine que `ci.resources.machines` déclare (`"to": "mac-mini"`). Une cible qui n'est pas une ressource déclarée est refusée, `local` compris, et `sf ci placement` et `sf workflow validate`
la signalent. C'est documenté dans [le système de workflow](../guide/workflow-system.md) ; la file ne le modifie pas.

## Codes de sortie

| Code | Signification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `N`  | Le code de sortie propre de la commande, transmis par `queue run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `75` | Aucun créneau à temps (`--wait`), ou aucun libre avec `--no-wait` : les occupants sont nommés, et une nouvelle tentative garde la place                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `2`  | `policy set` a dit non volontairement : une ressource non déclarée, un mode qui n'est pas `fixed`, un bloc `ci` qui n'est pas valide, une sorte qu'aucune ressource ne peut prendre, ou un placement que personne n'a validé (pas de `--yes`, et pas de terminal ou `--json`) ; `generate` a refusé : le placement n'est pas valide, rien n'a été écrit ; `machine analyze` a refusé : personne n'a consenti aux commandes (pas de `--yes`, et pas de terminal ou `--json`), rien ne s'est donc connecté ; `machine commit` a refusé : une machine que personne n'a validée, un bloc `ci` qui n'est pas valide, ou une machine qui ressemble à un hébergement mutualisé sans `--terms-allow-ci` (dit en premier, avant tout aperçu), rien n'a donc été écrit ; `machine join` a refusé : une machine sans engagement enregistré, un runner pour un dépôt public ou dont la visibilité n'a pas pu être lue, un Mac ou une machine Windows comme runner (elle rejoint la CI par un exécuteur seulement), un remote de push qui n'est pas sur github.com, ou un rattachement que personne n'a validé, rien n'a donc été écrit ; `machine verify` a dit non : les limites ne sont pas en vigueur (la différence est affichée en premier), personne n'a consenti aux commandes, un Mac ou une machine Windows, une machine qu'un exécuteur pilote, une machine que personne n'a enregistrée, ou un remote de push qui n'est pas sur github.com ; `machine remove` a refusé : une machine que personne n'a enregistrée (et dont le clone ne garde rien), un bloc `ci` qui n'est pas valide, une sorte de travail que le retrait lui-même laisserait sans nulle part où tourner (dite en premier, quelles que soient les options), un projet que `sf ci generate` refuserait une fois la machine partie, un `--move` que les contraintes refusent, ou un retrait que personne n'a validé (pas de `--yes`, et pas de terminal ou `--json`), rien n'a donc été écrit ; `policy set-needs` a dit non : des besoins que personne n'a validés, ou un bloc `ci` qui n'est pas valide |
| `1`  | La commande ne peut pas servir : pas un checkout Git, pas de `.saasfoundry.json` ou pas du JSON, un répertoire de file non inscriptible, un argument invalide, pas de commande après `--`, ou un bloc `ci` modifié depuis l'aperçu ; pour `machine` : un label, un alias, une option ou une valeur qui ne tient pas, un mot que personne n'a demandé après le label, un plafond au-dessus de ce que la machine a, une analyse interrompue ou d'une autre plateforme, un magasin du clone qui est un lien, lisible par d'autres, invalide, verrouillé trop longtemps ou verrouillé par quelque chose qui n'est pas un fichier de verrou (contrôlé avant toute connexion), une machine qui ne peut pas être jointe (le rapport dit pourquoi), ou une écriture qui a échoué (pour `analyze`, après l'affichage du rapport) ; pour `machine join` : un `--as` absent ou qui n'est ni `runner` ni `executor`, un jeton d'enregistrement passé en option (il n'est pas lu), ou une valeur que le kit ne peut pas porter ; pour `machine verify` : un label, un alias ou une option qui ne tient pas, aucun alias connu pour la machine, un service de runner dont le nom serait coupé par le runner, une machine qui ne peut pas être jointe ou qui termine sa session avant d'avoir tout répondu (une machine qu'on ne peut pas lire n'est jamais « en vigueur ») ; pour `machine remove` : un label, un `--move` ou une option qui ne tient pas, un `--move` pour une sorte qui ne tournait pas sur la machine, un bloc `ci` qui a changé depuis l'aperçu, un magasin du clone qui n'est pas valide (contrôlé avant toute écriture), ou une écriture qui a échoué (le manifeste d'abord, puis ce que le clone gardait de la machine : la commande dit laquelle a été écrite) ; pour `guide` : une étape qu'il n'a pas ; pour `policy set-needs` : une sorte ou un `--platform` qui ne tient pas, rien à enregistrer, ou un bloc `ci` qui a changé depuis l'aperçu                                                                                                           |

`sf ci placement` et `sf ci resources list` sortent avec `0` même quand le bloc a des problèmes : le défaut est lu et les problèmes sont affichés. `sf ci events` sort avec `0` pour toute lecture, un
journal absent ou seulement en partie lisible compris, et avec `1` pour une machine que le projet ne déclare pas, un `--since` ou un `--limit` qui ne tient pas, et pas de checkout ni de manifeste.
`machine analyze`, `machine commit`, `machine join`, `machine verify` et `machine remove` sortent avec `0` pour un rapport, un `--dry-run`, une machine déjà enregistrée comme montrée, et un « non »
tapé à l'invite ; `machine verify` sort aussi avec `0` quand les limites sont en vigueur, et quand l'engagement ne porte ni plafond ni priorité (il n'y a rien à vérifier, et rien n'est contacté). Un
`machine remove --dry-run` sort avec `0` sauf quand le retrait lui-même laisse une sorte de travail sans nulle part où tourner, ou laisse un projet que `sf ci generate` refuserait : il sort alors avec
`2`, puisque c'est ce qu'il est là pour dire. Une sorte qui n'avait nulle part où tourner avant le retrait et n'en a toujours pas est nommée, et ne change pas le code de sortie.

## Exemples

```bash
# Tout le parcours que suit un agent, puis une étape
sf ci guide
sf ci guide lend
```

```bash
# Où tourne chaque sorte de travail, et pourquoi
sf ci placement
```

```bash
# Ce que changerait le fait d'enregistrer que les builds de release utilisent des secrets, sans rien écrire ; puis l'enregistrer
sf ci policy set-needs release --secrets --dry-run
sf ci policy set-needs release --secrets --yes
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
# Ce que deviendrait le workflow pour le placement, sans rien écrire
sf ci generate --dry-run
```

```bash
# Écrire le workflow GitHub que le placement donne (un workflow modifié à la main va dans un fichier annexe .saasfoundry.new)
sf ci generate
```

```bash
# Les commandes que l'analyse d'une machine lancerait, sans rien connecter
sf ci machine analyze mac-mini --ssh builder --dry-run
```

```bash
# Lire la machine, une fois ces commandes lues (l'alias vient de votre propre configuration SSH)
sf ci machine analyze mac-mini --ssh builder --yes
```

```bash
# Ce que l'enregistrement de l'engagement de cette machine changerait, sans rien écrire
sf ci machine commit mac-mini --from-analysis --dry-run
```

```bash
# L'enregistrer, une fois le changement lu
sf ci machine commit mac-mini --from-analysis --yes
```

```bash
# Ce qu'un exécuteur déclare pour ce Mac (un Mac rejoint la CI par un exécuteur seulement), et ce que son enregistrement change ; rien d'écrit
sf ci machine join mac-mini --as executor --dry-run
```

```bash
# Le kit qui enregistre une machine Linux comme runner auto-hébergé, avec le script de ses limites, et ce que son enregistrement change ; rien d'écrit, rien de lancé
sf ci machine join build-box --as runner --dry-run
```

```bash
# Enregistrer que c'est un runner, une fois les deux scripts lus (vous les lancez ensuite sur la machine, comme la sortie le dit, avec le jeton dans SF_RUNNER_TOKEN)
sf ci machine join build-box --as runner --yes
```

```bash
# Les commandes qui liraient le service de ce runner, et rien de connecté
sf ci machine verify build-box --ssh builder --dry-run
```

```bash
# Les limites de l'engagement sont-elles en vigueur sur son service ? En lecture seule, en SSH, une fois ces commandes lues
sf ci machine verify build-box --ssh builder --yes
```

```bash
# Où tournerait chaque sorte de travail sans cette machine, et l'une n'a-t-elle nulle part où tourner ? Rien d'écrit
sf ci machine remove build-box --dry-run
```

```bash
# La retirer, une fois le changement lu, en disant où vont les suites de nuit
sf ci machine remove build-box --move nightly=local --yes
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

```bash
# Les heures que chaque machine prêtée a fait tourner en novembre, d'après le forge, et ce qu'un exécuteur a mesuré
sf ci report --month 2026-11
```

```bash
# Faire aller les jobs de ce Mac vers la ressource suivante que sa sorte peut utiliser quand il est occupé, au lieu de l'attendre (un exécuteur le lit ; un runner n'en a pas)
sf ci machine commit mac-mini --when-busy next --dry-run
```

```bash
# Ce qu'un exécuteur a enregistré sur ce Mac depuis le 1er décembre, et ce qu'il en a fait
sf ci events --machine mac-mini --since 2026-12-01
```
