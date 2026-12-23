# sf security

Déclarez le contrôle de sécurité des dépendances du projet là où les outils le lisent.

Le harness installe un contrôle dans chaque projet qu'il gère (voir [Sécurité des dépendances](/fr/guide/dependency-security)). `sf security` enregistre quel check est ce contrôle et où est son
rapport, dans `.saasfoundry.json` (`security.scan`) et, quand le dépôt en a un, dans `.molten/project.json` (`ci.security`, la déclaration que lit MoltenTerm). Un outil qui lit l'un ou l'autre suit le
contrôle sans vous poser de question.

`sf new` et chaque `sf update` le font déjà. `sf security declare` est la commande qui résout ce qu'ils n'ont fait que signaler.

Un projet a un seul contrôle de dépendances. Quand il lance déjà le sien, `sf security scan` enregistre s'il le garde ou s'il utilise celui du harness (voir
[Un projet qui a déjà un contrôle](/fr/guide/dependency-security#un-projet-qui-a-deja-un-controle)).

Quand le contrôle fait échouer une pull request, `sf security classify` dit si la pull request est responsable des avis qui la bloquent ou si elle les partage avec toutes les autres.

## Utilisation

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
sf security scan keep [--remove <chemin>...] [--molten <choix>] [--non-interactive] [--dry-run] [--json]
sf security scan replace [--remove <chemin>...] [--molten <choix>] [--non-interactive] [--dry-run] [--json]
sf security scan status [--json]
sf security scan clear [--json]
sf security classify --pr <numéro> --check <nom> [--json]
```

Exécutez la commande depuis la racine du projet, c'est-à-dire le dossier qui contient `.saasfoundry.json`.

## `sf security declare`

| Option              | Description                                                                                                          | Valeur par défaut |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `--molten <choix>`  | Que faire quand `.molten/project.json` déclare un autre contrôle : `replace`, `adopt` ou `leave`. Rien n'est demandé | -                 |
| `--non-interactive` | Ne jamais poser de question : une différence est signalée et rien n'est écrit                                        | -                 |
| `--dry-run`         | Indiquer ce qui serait écrit, ne rien écrire                                                                         | -                 |
| `--json`            | Afficher un document JSON (implique `--non-interactive`)                                                             | -                 |

Ce qu'elle fait, dépôt par dépôt (la racine du projet, ou chaque dépôt d'un multirepo) :

| Situation                                                                | Résultat                                                                                                        |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| Le contrôle du harness n'est pas installé et le manifeste n'en a aucun   | Rien n'est déclaré                                                                                              |
| Le contrôle est installé, `.saasfoundry.json` n'a pas de `security.scan` | `security.scan` est enregistré                                                                                  |
| `.saasfoundry.json` a déjà un `security.scan`                            | Il n'est jamais écrasé : c'est la déclaration à laquelle `.molten/project.json` est ramené                      |
| Il n'y a pas de `.molten/project.json`                                   | Rien de plus : la CLI ne le crée jamais                                                                         |
| `.molten/project.json` n'a pas de `ci.security`                          | Il est ajouté. Le reste du fichier reste identique octet pour octet, et le résultat est relu avant d'être écrit |
| `.molten/project.json` déclare le même contrôle                          | Rien n'est écrit. La casse, les espaces et l'ordre des checks ne comptent pas comme une différence              |
| `.molten/project.json` déclare un autre contrôle                         | Les deux sont montrées et vous choisissez, voir ci-dessous                                                      |
| Le fichier est illisible, ou c'est un lien                               | Il n'est pas touché, et la commande sort avec le code 1                                                         |
| La déclaration est de celles que MoltenTerm refuserait                   | `.molten/project.json` n'est pas écrit, et les problèmes sont listés                                            |

### Un autre contrôle dans `.molten/project.json`

| Choix     | Effet                                                                                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------- |
| `replace` | `.molten/project.json` prend la déclaration du projet. Seul `ci.security` est réécrit                                      |
| `adopt`   | `.saasfoundry.json` enregistre la déclaration du fichier ; le fichier n'est pas touché. Refusé si MoltenTerm la refuserait |
| `leave`   | Les deux restent comme ils sont. Le manifeste garde la déclaration du harness ; la question est reposée la fois suivante   |

Sans `--molten`, la commande pose la question. Avec `--non-interactive`, `--json` ou `--dry-run`, elle n'en pose jamais : elle n'écrit rien et affiche les deux déclarations. Le choix vous revient : un
agent ne le fait pas à votre place.

## `sf security status`

Affiche le contrôle déclaré et l'état de chaque `.molten/project.json` par rapport à lui (`same`, `differs`, pas de `ci.security`, absent, illisible). Elle lit les fichiers et ne lance jamais
`molten`. `--json` affiche la même chose sous forme de document.

## `sf security scan`

Un seul contrôle de dépendances par projet : enregistre la réponse du développeur, une fois, dans `.saasfoundry.json` sous `security.choice`
(`{ "scan": "harness" | "project", "decidedAt": "<date>" }`).

| Commande                   | Ce qu'elle fait                                                                                                                                                                                          |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sf security scan keep`    | Enregistre `project`. Le harness n'installe aucun contrôle, et le contrôle que le projet lance est déclaré là où les outils le lisent. Propose de retirer le contrôle du harness s'il est installé aussi |
| `sf security scan replace` | Enregistre `harness`. Ne retire que les workflows que vous nommez ou confirmez, et installe le contrôle du harness dès qu'aucun autre workflow n'en lance un                                             |
| `sf security scan status`  | Affiche le choix enregistré, les contrôles trouvés dans chaque dépôt et si le harness peut installer le sien. Lecture seule ; `--json` affiche la même chose sous forme de document                      |
| `sf security scan clear`   | Reprend le choix : le prochain `sf update` interactif redemande. N'installe et ne retire rien                                                                                                            |

`keep` et `replace` prennent les options ci-dessous. Relancer l'une avec la même réponse est sans effet : elle garde la date de la première réponse.

| Option              | Description                                                                                                                                                | Défaut |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `--remove <chemin>` | Retire ce fichier. Il doit être de ceux que la commande liste comme retirables ; à répéter pour plusieurs. Rien n'est retiré qui ne soit nommé ou confirmé | -      |
| `--molten <choix>`  | Que faire quand `.molten/project.json` déclare un autre contrôle que celui-ci : `replace`, `adopt` ou `leave`                                              | -      |
| `--non-interactive` | Ne jamais demander : seuls les fichiers nommés avec `--remove` sont retirés                                                                                | -      |
| `--dry-run`         | Rapporte ce qui serait enregistré et retiré, ne change rien                                                                                                | -      |
| `--json`            | Affiche un seul document JSON (implique `--non-interactive`)                                                                                               | -      |

Ce qui est retirable :

| Commande  | Retirable                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replace` | Un workflow dont **tous** les jobs lancent un scanner. Un job de contrôle dans un workflow qui fait autre chose est nommé, jamais modifié            |
| `keep`    | Les fichiers du contrôle propre du harness que la CLI a écrits et que vous n'avez pas modifiés. Un fichier modifié est laissé, et la commande le dit |

Sans `--remove`, une exécution interactive demande pour chaque fichier retirable, avec non par défaut. Une exécution scriptée (`--non-interactive`, `--json`) ne retire que les fichiers nommés avec
`--remove`, et un chemin qui n'est pas retirable est une erreur avant toute écriture.

### Qui la lance

Le choix est celui du développeur. Le harness met `sf security scan keep|replace|clear` et `sf security declare --molten replace|adopt|leave` dans les permissions qui demandent, et son hook de garde
les refuse à un agent à qui une tâche a été confiée : un agent délégué n'enregistre jamais le choix. `sf security status` et `sf security scan status` ne font que lire, et sont autorisées. Quand
`sf update` ou `sf status` signale un contrôle sans choix enregistré, l'agent demande une fois au développeur, puis lance la commande que le développeur choisit.

## `sf security classify`

Quand un nouvel avis est publié pendant la nuit, le contrôle passe au rouge sur chaque pull request ouverte, et aucune ne l'a apporté. Le corriger dans l'une d'elles est le mauvais endroit : la même
correction serait refaite dans chacune. `sf security classify` est la question qu'un agent pose en premier, pour un check en échec d'une pull request. Est-ce le contrôle déclaré ? Si oui, lesquels des
avis qui le bloquent viennent du diff de cette pull request, et lesquels n'en viennent pas ?

| Option          | Description                                                                                                                                               | Valeur par défaut |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| `--pr <numéro>` | La pull request dont le check a échoué                                                                                                                    | obligatoire       |
| `--check <nom>` | Le check en échec, tel que la pull request l'affiche : `<workflow> / <job>` (avec ou sans l'événement derrière, comme `(pull_request)`), ou le nom du job | obligatoire       |
| `--json`        | Affiche la réponse versionnée en un seul document JSON                                                                                                    | -                 |

Elle lit la déclaration de `.saasfoundry.json` (`security.scan`), puis GitHub, sur le dépôt que nomme le remote `origin` : la pull request, les checks de son commit de tête, le run du check en échec
et son job (pour la tentative), le rapport dans l'artefact de ce run, et les fichiers du diff de la pull request. Quand le diff modifie `.saasfoundry.json` ou un lockfile npm, elle lit aussi ce
fichier à la base de fusion de la pull request, et le lockfile à sa tête. Elle n'écrit rien, ni sur GitHub ni sur le disque, et ne lit jamais le journal d'un run : les avis viennent de `report.json`.

### Les verdicts

| Verdict          | `classified` | Ce que fait l'agent                                                                                                                                    |
| ---------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `not-scan`       | `false`      | Le check n'est pas le contrôle déclaré (ou le projet n'en déclare aucun). C'est un check rouge ordinaire : la règle habituelle de In Review s'applique |
| `not-classified` | `false`      | C'est le contrôle déclaré, mais rien de sûr ne peut être dit (la `reason` dit pourquoi). Il le dit, et traite le check comme un check rouge ordinaire  |
| `own`            | `true`       | Chaque avis bloquant vient du diff de cette pull request. Il les corrige dans la pull request, comme pour tout check rouge                             |
| `shared`         | `true`       | Aucun avis bloquant ne vient du diff. C'est un blocage partagé : l'agent ne le corrige pas dans cette pull request                                     |
| `split`          | `true`       | Les deux. La pull request corrige les avis de `own` ; ceux de `shared` sont un blocage partagé                                                         |

### À qui est un avis

Un avis est **propre** à la pull request quand quelque chose que le diff modifie pourrait apporter son paquet ou son module. C'est la règle des fichiers, et elle est toujours appliquée en premier :

| Écosystème | Le diff modifie                                                                                                                                                                                                                                                                         |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm        | Le `package-lock.json`, le `npm-shrinkwrap.json` ou le `package.json` du dossier de l'avis (`location`), ou le `package.json` d'un workspace que ce lockfile couvre. Un `.npmrc`, le lockfile d'un autre gestionnaire ou un fichier de workspace dans ce dossier ou au-dessus           |
| Go         | N'importe quel fichier sous le dossier du module de l'avis (tout le dépôt pour un module à la racine), ou, n'importe où dans le dépôt, un fichier que Go compile ou avec lequel il compile (`.go`, `.c`, `.h`, `go.mod`, `go.sum`, `go.work`, `vendor/modules.txt`…, listés ci-dessous) |
| Tous       | Un fichier que `security.scan.dependencyfiles` nomme, comme chemin, glob ou dossier                                                                                                                                                                                                     |

Un fichier renommé compte sous ses deux noms. L'avis est **partagé** seulement quand le diff ne modifie rien de tout cela. Le test porte sur les fichiers et non sur le paquet : une pull request qui
ajoute une dépendance dont la propre dépendance est la vulnérable modifie un manifeste sans jamais nommer le paquet vulnérable, et cet avis reste le sien. Un monorepo à plusieurs lockfiles se lit
lockfile par lockfile : une modification de `web/package-lock.json` rend propres à la pull request les avis de `web` et laisse partagés ceux de `api`.

Go n'a pas de règle plus légère. La politique bloque un avis Go quand le code appelle la fonction vulnérable : une pull request qui ajoute seulement `api/handler.go`, appelant une fonction d'un module
déjà requis, transforme un avis qui ne bloquait pas en avis qui bloque, sans aucun fichier de dépendances dans son diff. N'importe quel fichier sous le module compte, quel qu'il soit.

Un module compile aussi du code qui n'est pas sous lui : une directive `replace` de son `go.mod` (`replace example.com/lib => ../lib`), ou un `use` d'un `go.work`, le pointe vers n'importe quel
dossier du dépôt, et la commande ne les lit pas pour suivre le chemin. Un avis Go est donc propre dès que le diff modifie, **n'importe où dans le dépôt**, un fichier que Go compile ou qui pilote sa
compilation : `.go`, `.s`, `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.m` ou `.syso` (les fichiers C, C++, Objective-C et assembleur que cgo compile), `go.mod`, `go.sum`, `go.work`,
`go.work.sum` ou `vendor/modules.txt`. Les extensions sont comparées sans tenir compte de la casse, et un fichier renommé compte sous ses deux noms. C'est trop large dans un dépôt qui contient
plusieurs modules Go indépendants, où une modification dans l'un rend propres les avis des autres, et c'est le côté sûr : la pull request les corrige, comme pour tout check rouge.

`security.scan.dependencyfiles` doit nommer la politique et chaque fichier d'où le contrôle s'exécute (par exemple `security/dependencies.json` et `scripts/saasfoundry/dependency-*.cjs`). La commande
ne peut pas connaître un fichier que la déclaration ne liste pas, et une pull request qui en modifie un peut changer ce que le contrôle bloque.

#### Le lockfile npm que le diff modifie

Avec la seule règle des fichiers, une pull request qui touche le lockfile d'un dossier serait propriétaire de chaque avis de ce dossier, même d'un avis publié pendant la nuit dans un paquet qu'elle
n'a pas modifié. Pour npm, la commande va un pas plus loin, afin qu'un tel avis ne soit pas corrigé dans la mauvaise pull request. Quand le diff modifie le lockfile du dossier de l'avis (et, en dehors
de lui, seulement des fichiers `package.json` de ce dossier ou de ses workspaces), elle lit ce lockfile à la **base de fusion** de la pull request et à sa tête, depuis GitHub, et compare le paquet :

- Il est **partagé** (`lockfile-entry-unchanged`) seulement quand le lockfile de la base de fusion contient le paquet exactement comme il est maintenant : la même version, aux mêmes places de l'arbre,
  avec les mêmes `resolved`, `integrity` et drapeaux `dev`, `optional`, `devOptional` et `peer`, atteint par les mêmes dépendances de production depuis la racine et depuis chaque workspace, et la même
  liste de workspaces. La même version trouvée ailleurs dans l'arbre alors que le diff y ajoute un nouveau chemin, ou change son `resolved` ou son `integrity`, n'est pas cela.
- Il est **propre** (`lockfile-entry-changed`) quand l'un de ces points diffère.
- Il est aussi **propre**, et jamais partagé, chaque fois que la comparaison ne peut pas être faite (`lockfile-not-compared`) : le rapport ne donne pas de version, le lockfile manque à la base de
  fusion ou à la tête, il est en `lockfileVersion` 1, invalide, de plus de 8 Mio ou de plus de 100000 entrées, GitHub ne peut pas être lu, ou plus de dix lockfiles seraient à comparer.

Les formats comparés sont `package-lock.json` et `npm-shrinkwrap.json`, en `lockfileVersion` 2 ou 3. Tout autre cas garde la seule règle des fichiers et dit `dependency-file-changed` : un manifeste
modifié sans lockfile dans le diff, le lockfile d'un autre gestionnaire, un module Go, un fichier renommé parmi ceux qui apportent l'avis, un `.npmrc`, et tout fichier que
`security.scan.dependencyfiles` nomme, la politique et les scripts du contrôle compris.

Chaque avis dit quelle règle a tranché dans sa `reason`, pour qu'un lecteur distingue un fichier dont on a seulement vu qu'il changeait d'un lockfile qui a été comparé :

| `reason` d'un avis           | À qui   | La règle                                                                                                                   |
| ---------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `dependency-file-changed`    | propre  | Un fichier que le diff modifie pourrait l'apporter, et aucune comparaison ne s'applique                                    |
| `lockfile-entry-changed`     | propre  | Le lockfile a été comparé à celui de la base de fusion, et le paquet n'y est pas comme il est maintenant                   |
| `lockfile-not-compared`      | propre  | Le lockfile est dans le diff et n'a pas pu être comparé : la réponse sûre                                                  |
| `lockfile-entry-unchanged`   | partagé | Le lockfile est dans le diff, et le paquet est dans celui de la base de fusion tel qu'il est maintenant : `files` est vide |
| `no-dependency-file-changed` | partagé | Le diff ne modifie aucun des fichiers qui pourraient l'apporter                                                            |

Le prix du côté sûr est payé par la pull request, jamais l'inverse : ce que la commande ne peut pas établir est un avis propre, corrigé dans la pull request comme tout check rouge aujourd'hui.

### Quand elle ne classe pas

Le rapport, l'artefact, le diff et chacun de leurs champs sont écrits par qui a ouvert la pull request, ou par un programme qu'elle a modifié. La commande lit chacun avec une borne et une forme
stricte, n'exécute rien, et ne prend aucun chemin dans ce qu'elle lit. Tout ce qui manque, est coupé, trop grand, incohérent ou d'une forme inconnue est `not-classified`, jamais `shared` :

| `reason`                    | Pourquoi                                                                                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `declaration-invalid`       | `security.scan` n'est pas utilisable                                                                                                                                        |
| `no-report-declared`        | Le contrôle déclaré ne nomme aucun `report`                                                                                                                                 |
| `report-format-unsupported` | Le rapport déclaré n'est pas au format `moltenterm`                                                                                                                         |
| `unsupported-forge`         | Le remote `origin` n'est pas un dépôt GitHub                                                                                                                                |
| `gh-missing`                | Le CLI GitHub n'est pas installé                                                                                                                                            |
| `no-access`                 | `gh` n'est pas connecté, ou n'a pas accès au dépôt (GitHub répond 404 à un dépôt qu'il cache)                                                                               |
| `rate-limited`              | La limite de débit de GitHub est atteinte                                                                                                                                   |
| `no-network`                | GitHub n'a pas répondu                                                                                                                                                      |
| `forge-error`               | GitHub a répondu quelque chose que la commande ne sait pas utiliser                                                                                                         |
| `pull-request-closed`       | La pull request est fermée ou fusionnée                                                                                                                                     |
| `fork-pull-request`         | La pull request vient d'un fork : elle a écrit le workflow qui a écrit le rapport                                                                                           |
| `check-not-found`           | Le commit de tête n'a aucun check de ce nom                                                                                                                                 |
| `check-not-failing`         | Le check a réussi (ou a été annulé ou ignoré)                                                                                                                               |
| `check-pending`             | Le check n'est pas terminé                                                                                                                                                  |
| `ambiguous-check`           | Plusieurs checks en échec de la pull request portent ce nom                                                                                                                 |
| `not-an-actions-job`        | Le check n'est pas un job GitHub Actions de ce dépôt : il n'a donc ni run ni tentative                                                                                      |
| `run-not-for-head`          | Le run, l'artefact ou le diff n'est pas celui du commit où en est la pull request                                                                                           |
| `no-report`                 | Le run n'a laissé aucun artefact que `report.artifact` nomme                                                                                                                |
| `report-not-for-attempt`    | Le run a de tels artefacts, mais aucun de la tentative qui a produit le check en échec                                                                                      |
| `report-expired`            | L'artefact a expiré                                                                                                                                                         |
| `report-too-large`          | L'artefact (plus de 64 Mio), le rapport (plus de 8 Mio) ou la liste des avis bloquants (plus de 500) dépasse ce qu'elle lit                                                 |
| `report-unreadable`         | L'archive est abîmée, ou ne contient pas le fichier que nomme `report.file`                                                                                                 |
| `report-invalid`            | Le rapport est coupé, n'est pas de schéma 1, ses totaux ne correspondent pas à sa liste, un avis nomme un dossier que nul lockfile couvre…                                  |
| `scanner-input-failure`     | Le rapport dit que le contrôle n'a pas pu rendre de verdict : il ne nomme aucun avis à classer                                                                              |
| `no-blocking-advisory`      | Le rapport ne contient aucun avis bloquant : le check est rouge pour une autre raison                                                                                       |
| `diff-truncated`            | GitHub liste moins de fichiers que la pull request n'en modifie (il en liste 3000 au plus) : un fichier de dépendances pourrait manquer                                     |
| `scan-changed`              | La pull request modifie ce d'où le contrôle s'exécute (son workflow, tout ce qui est sous `.github/`, le `.npmrc` racine) : un rapport qu'elle peut réécrire ne prouve rien |
| `declaration-changed`       | La pull request modifie `security.scan` dans `.saasfoundry.json` : la déclaration qu'elle lit est alors celle de la pull request                                            |
| `declaration-unverified`    | Le diff touche `.saasfoundry.json`, et la déclaration de la base de fusion ne peut être ni lue ni comparée                                                                  |

`not-scan` a deux raisons : `no-scan-declared` (aucun `security.scan` dans le manifeste) et `check-not-declared` (le check n'est pas l'un des `security.scan.checks`).

Le rapport est celui de la tentative qui a produit le check en échec. Un run relancé laisse un artefact par tentative (`dependency-security-<numéro du run>-<tentative>`) : la commande demande à GitHub
à quelle tentative appartient le job en échec et lit seulement l'artefact le plus récent de cette tentative. Quand le nom ne dit aucune tentative, un artefact n'est pris que pour un run qui n'a jamais
été relancé.

La déclaration est lue dans le dépôt extrait, qui est la version de la pull request quand celle-ci modifie `.saasfoundry.json`. Quand le diff touche ce fichier, la commande le lit à la base de fusion
de la pull request et compare `security.scan` à celui qu'elle utilise : s'ils diffèrent, c'est `declaration-changed` ; si la déclaration de la base de fusion ne peut pas être obtenue, c'est
`declaration-unverified`. Dans les deux cas, le check est un check rouge ordinaire.

### La réponse

`--json` affiche ce document. Il est versionné : dans `securityClassifyVersion` 1, une clé n'est jamais renommée ni changée de sens, et un verdict ou une raison n'est jamais retiré. Les clés sont
toujours là, dans cet ordre. La sortie pour une personne donne les mêmes faits en quelques lignes.

| Clé                       | Valeur                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `securityClassifyVersion` | `1`                                                                                                                                |
| `pullRequest`             | La pull request demandée                                                                                                           |
| `check`                   | Le check tel qu'il a été demandé, nettoyé et coupé à 200 caractères                                                                |
| `verdict`                 | Un des verdicts ci-dessus                                                                                                          |
| `classified`              | `true` pour `own`, `shared` et `split`                                                                                             |
| `scan`                    | Si le check est le contrôle déclaré : `true`, `false`, ou `null` quand la déclaration n'a pas pu être lue                          |
| `reason`                  | Pourquoi le check n'est pas le contrôle, ou n'a pas été classé ; `null` pour un verdict classé                                     |
| `message`                 | Ce qu'il faut faire, en une phrase écrite par la commande : aucun mot du rapport n'y figure                                        |
| `head`                    | `{ sha, base }` : le commit dont parle le verdict, et la branche où va la pull request ; `null` avant que la pull request soit lue |
| `report`                  | `{ status, generatedAt, run, artifact }` du rapport lu ; `null` quand aucun n'a été lu                                             |
| `own`                     | Les avis bloquants que la pull request apporte (une liste des objets ci-dessous)                                                   |
| `shared`                  | Les avis bloquants qu'elle n'apporte pas                                                                                           |
| `counts`                  | `{ blocking, own, shared }`                                                                                                        |

Chaque avis a `id`, `ecosystem` (`npm` ou `go`), `package`, `version`, `fixedVersion` (`null` quand le rapport n'en donne pas), `severity`, `surface`, `location` (le dossier du lockfile ou du module
Go, `.` pour la racine), `reason` (la règle qui a tranché, une des cinq de « À qui est un avis ») et `files` : les fichiers du diff qui apportent un avis propre, cinq au plus, vide pour un avis
partagé.

```json
{
  "securityClassifyVersion": 1,
  "pullRequest": 12,
  "check": "Dependency security / Dependency security",
  "verdict": "split",
  "classified": true,
  "scan": true,
  "reason": null,
  "message": "Some blocking advisories come from this pull request's diff and the others do not: fix the own advisories in this pull request; the shared ones are a shared blocker, not fixed here.",
  "head": { "sha": "3f9c2a7d41b8e6a05c1d9f2e7b4a8c6d0e1f2a3b", "base": "develop" },
  "report": { "status": "blocked-policy", "generatedAt": "2026-12-23T05:17:00Z", "run": 555, "artifact": "dependency-security-214-1" },
  "own": [
    {
      "id": "GHSA-aaaa-1111-bbbb",
      "ecosystem": "npm",
      "package": "axios",
      "version": "1.6.0",
      "fixedVersion": "1.6.8",
      "severity": "high",
      "surface": "shipped-runtime",
      "location": "web",
      "reason": "lockfile-entry-changed",
      "files": ["web/package-lock.json"]
    }
  ],
  "shared": [
    {
      "id": "GHSA-cccc-2222-dddd",
      "ecosystem": "npm",
      "package": "semver",
      "version": "7.5.1",
      "fixedVersion": "7.5.2",
      "severity": "high",
      "surface": "shipped-runtime",
      "location": "api",
      "reason": "no-dependency-file-changed",
      "files": []
    }
  ],
  "counts": { "blocking": 2, "own": 1, "shared": 1 }
}
```

Le `message` est écrit en anglais, dans toutes les langues de la documentation : c'est un texte que lit un agent, et il ne change pas avec la langue de la page.

Chaque mot venu du rapport, du diff ou du check arrive dans la sortie avec chaque caractère auquel un terminal obéit remplacé par `?`. La sortie ne contient ni adresse, ni compte, ni nom de dépôt, ni
ligne de journal.

### Codes de sortie

| Code | Signification                                                                                                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Une réponse a été donnée, quel que soit le verdict : blocage partagé, défaut propre, check qui n'est pas le contrôle, contrôle non classé, y compris un accès manquant ou pas de réseau |
| `1`  | La commande est inutilisable : pas de `.saasfoundry.json` (ou pas du JSON), un `--pr` qui n'est pas le numéro d'une pull request, un `--check` vide ou de plus de 500 caractères        |

Le verdict est dans la réponse, pas dans le code de sortie : un agent qui lit un code non nul d'une commande qu'il a lancée comprend que la commande a cassé.

Avec `--json`, une commande inutilisable affiche une ligne sur la sortie, `{ "securityClassifyVersion": 1, "error": "<ce qui ne va pas>" }`, et sort avec 1 : la même clé de version qu'une réponse,
puis la phrase que la commande a écrite, nettoyée comme tout autre texte de la sortie. Un lecteur du flux la distingue d'une réponse par la clé `error`, qu'une réponse n'a jamais. Sans `--json`, elle
affiche `Error: <ce qui ne va pas>` sur la sortie d'erreur.

## La déclaration

```json
"security": {
  "scan": {
    "checks": ["Dependency security / Dependency security"],
    "report": { "artifact": "dependency-security-*", "file": "report.json", "format": "moltenterm" },
    "dependencyfiles": ["security/dependencies.json", "scripts/saasfoundry/dependency-*.cjs"]
  }
}
```

La forme est celle du `ci.security` de MoltenTerm. `report.format` vaut `moltenterm`, `govulncheck`, `npm-audit` ou `osv`. La commande vérifie une déclaration comme MoltenTerm le fait : elle n'écrit
donc jamais un bloc que MoltenTerm refuse.

## Exemples

```bash
# Qu'est-ce qui serait écrit ?
sf security declare --dry-run
```

```bash
# .molten/project.json dit autre chose : garder la déclaration du projet
sf security declare --molten replace
```

```bash
# ... ou prendre la déclaration du fichier comme celle du projet
sf security declare --molten adopt
```

```bash
# Le projet lance son propre contrôle : le garder, le harness n'en installe aucun
sf security scan keep
```

```bash
# Utiliser plutôt le contrôle du harness, et retirer le workflow où vivait le contrôle du projet
sf security scan replace --remove .github/workflows/audit.yml
```

```bash
# Que lance le projet, et le harness peut-il installer le sien ?
sf security scan status
```

## Voir aussi

- [Sécurité des dépendances](/fr/guide/dependency-security) — ce que le contrôle vérifie, où il est déclaré, et ce qui se passe quand le projet a déjà un contrôle
- [`sf status`](/fr/cli/sf-status) — affiche la ligne `dependency-scan`
- [`sf update`](/fr/cli/sf-update) — déclare le contrôle à chaque mise à jour, et demande une fois quand le projet en a déjà un
