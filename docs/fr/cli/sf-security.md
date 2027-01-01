# sf security

Déclarez le contrôle de sécurité des dépendances du projet là où les outils le lisent.

Le harness installe un contrôle dans chaque projet qu'il gère (voir [Sécurité des dépendances](/fr/guide/dependency-security)). `sf security` enregistre quel check est ce contrôle et où est son
rapport, dans `.saasfoundry.json` (`security.scan`) et, quand le dépôt en a un, dans `.molten/project.json` (`ci.security`, la déclaration que lit MoltenTerm). Un outil qui lit l'un ou l'autre suit le
contrôle sans vous poser de question.

`sf new` et chaque `sf update` le font déjà. `sf security declare` est la commande qui résout ce qu'ils n'ont fait que signaler.

Un projet a un seul contrôle de dépendances. Quand il lance déjà le sien, `sf security scan` enregistre s'il le garde ou s'il utilise celui du harness (voir
[Un projet qui a déjà un contrôle](/fr/guide/dependency-security#un-projet-qui-a-deja-un-controle)).

Quand le contrôle fait échouer une pull request, `sf security classify` dit si la pull request est responsable des avis qui la bloquent ou si elle les partage avec toutes les autres. Pour un blocage
partagé, `sf security ticket` le dépose une fois, dans l'outil de tickets. Quand le correctif est prêt, `sf security unblock` dit quelles pull requests son merge débloque, puis le vérifie.

## Utilisation

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
sf security scan keep [--remove <chemin>...] [--molten <choix>] [--non-interactive] [--dry-run] [--json]
sf security scan replace [--remove <chemin>...] [--molten <choix>] [--non-interactive] [--dry-run] [--json]
sf security scan status [--json]
sf security scan clear [--json]
sf security classify --pr <numéro> --check <nom> [--json]
sf security ticket --pr <numéro> --check <nom> [--dry-run] [--json]
sf security unblock list --ticket <ticket> --fix <numéro> [--json]
sf security unblock verify --ticket <ticket> --fix <numéro> [--dry-run] [--json]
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

## `sf security ticket`

Un blocage partagé se corrige une fois, et non dans chaque pull request. `sf security ticket` est la commande qu'un agent lance une fois que `sf security classify` a dit qu'un check en échec est un
blocage partagé : elle dépose le blocage dans l'outil de tickets, dans un seul ticket, quelle que soit la pull request qui l'a remarqué la première. Le ticket ouvert qui liste déjà les avis reçoit ce
qui lui manque, et un ticket n'est créé que si aucun ne les liste.

| Option          | Description                                                                                        | Valeur par défaut |
| --------------- | -------------------------------------------------------------------------------------------------- | ----------------- |
| `--pr <numéro>` | La pull request dont le check a échoué                                                             | obligatoire       |
| `--check <nom>` | Le check en échec, tel que la pull request l'affiche, exactement comme pour `sf security classify` | obligatoire       |
| `--dry-run`     | Dit ce qui serait créé ou modifié, et n'écrit rien                                                 | -                 |
| `--json`        | Affiche la réponse versionnée en un seul document JSON                                             | -                 |

Elle écrit des tickets : le harness ne l'autorise donc pas sans demander, comme il le fait pour les commandes qui ne font que lire. `sf security classify` en est une : elle lit le rapport d'un
lancement et le diff de la pull request, n'écrit ni ticket, ni fichier, ni commentaire, et le harness l'autorise comme `sf security status`.

### Ce qu'elle fait

1. Elle lance elle-même `sf security classify`, dans le même processus, pour la pull request et le check. Un verdict ne lui est jamais transmis. Seuls `shared`, et les avis `shared` d'un `split`, vont
   plus loin : pour tout autre verdict la réponse est `not-shared`, et l'outil de tickets n'est interrogé sur rien.
2. Elle demande à l'adaptateur de l'outil de tickets du projet ce qu'il implémente (`capabilities --json`, qui est local). Un outil qui ne déclare pas toutes les commandes dont le flux a besoin ne
   crée rien : la réponse est `unsupported`, elle nomme les commandes qui manquent et liste les avis, pour qu'ils soient déposés à la main.
3. Elle cherche, par l'adaptateur, les tickets **ouverts** dont le corps contient la ligne de marqueur de l'un des avis. L'adaptateur lit lui-même les issues ouvertes, des plus récentes aux plus
   anciennes, et non l'index de recherche : l'index a quelques secondes de retard sur une création, et deux lancements ne verraient chacun rien. Il les lit par curseur, qu'une issue qui se ferme
   pendant la lecture des pages ne décale pas (un numéro de page bougerait, et un ticket pourrait tomber entre deux pages alors que la liste dit être allée au bout), et les pull requests du dépôt,
   qu'une page de la liste REST compte, ne sont pas des issues et ne sont pas lues. La liste est lue jusqu'au bout, ou la commande s'arrête (`search-incomplete`) : le ticket cherché pourrait être dans
   le reste.
4. Quand un ticket **ouvert** liste l'un des avis, ce ticket est le bon. S'il y en a plusieurs, c'est le plus ancien, et les autres sont **laissés ouverts, tels quels**, et nommés dans un
   avertissement et sous `others` : cette commande ne ferme aucun ticket, hormis celui qu'elle a elle-même créé dans le même lancement (étape 6). Le ticket est relu juste avant chaque écriture, et ce
   qui lui manque est fusionné dans **ce** corps, et non dans la copie que la recherche a renvoyée minutes plus tôt : ce qu'une personne a tapé entre-temps reste. Ce qui lui manque est ajouté : les
   avis (une ligne du tableau et une ligne de marqueur chacun) et la pull request, dans la liste des pull requests bloquées. Un ticket auquel il ne manque rien n'est pas écrit du tout. Avant d'écrire,
   la commande vérifie de nouveau que le ticket est toujours ouvert, toujours cru et liste toujours un avis ; sinon elle cherche encore une fois, et un ticket qui a de nouveau disparu est un échec
   (`write-failed`). Un ticket dont l'auteur est un membre ou un collaborateur dont la permission n'a pas pu être lue est lu et lié, mais jamais écrit : la recherche est dite en échec
   (`search-failed`) avant toute écriture. Après l'écriture le ticket est relu, puis une fois de plus deux secondes après, et réécrit par-dessus une modification concurrente qui a pris sa place ; un
   avertissement dit quand un texte d'une personne n'y est plus. L'écriture remplace le corps entier, et aucun outil de tickets n'écrit à la condition que le corps soit toujours celui qui a été lu :
   un texte enregistré par quelqu'un d'autre dans les quelques secondes entre la lecture et l'écriture est remplacé, et la commande ne peut pas l'empêcher. Elle le découvre après coup là où la forge
   garde l'historique des modifications d'un corps. Cet historique contient, pour chaque enregistrement, l'heure de l'enregistrement et le **corps entier** qu'il a écrit, et il enregistre deux fois le
   premier enregistrement d'un ticket, la seconde entrée contenant le corps qu'il a remplacé, avec l'heure de création du ticket. L'enregistrement de la commande est celui qui a écrit le corps que la
   commande a écrit ; tout autre enregistrement fait après la dernière modification que la commande a lue, quel que soit le compte (un développeur et son agent en partagent d'ordinaire un), dont le
   texte n'est plus dans le ticket donne **un seul** avertissement : le numéro du ticket et l'heure de l'enregistrement, et où regarder, l'historique des modifications du ticket. L'avertissement
   n'imprime ni compte ni texte de l'enregistrement : l'historique est écrit par quiconque peut modifier le ticket. Quand la forge ne donne aucun historique, rien n'est dit, et rien n'est affirmé :
   cette fenêtre reste ouverte. Une seconde course reste ouverte aussi : un enregistrement qui a lu l'ancien corps et arrive après la seconde relecture du ticket, plus de deux secondes après
   l'écriture, remplace ce que ce lancement a ajouté, et rien ne regarde de nouveau, si bien qu'une pull request que ce lancement a listée peut manquer au ticket ; elle est listée de nouveau quand la
   commande est relancée pour cette pull request.
5. Quand aucun ne les liste, elle lit les tickets **fermés** qui listaient un avis, au mieux : un ticket fermé n'est jamais rouvert, et le nouveau ticket le lie, sous « Earlier tickets ». Une liste
   des tickets fermés qui ne peut pas être lue, ou pas jusqu'au bout (un dépôt contient plus d'issues et de pull requests fermées que la commande n'en lit), n'arrête rien : le nouveau ticket n'en lie
   aucun, et un avertissement le dit. La commande refuse (`ambiguous-block`) quand un ticket ouvert d'un mainteneur contient la ligne de marqueur d'un avis et aucun bloc généré qu'elle sache lire (un
   marqueur de fin qu'une personne a retiré, un bloc de code resté ouvert qui avale le bloc) : ce ticket ne peut pas être écrit, et ce n'est pas rien, donc aucun ticket n'est créé à côté ; la réponse
   le nomme, et le ticket de quelqu'un qui ne peut pas écrire n'en est jamais la cause. Elle refuse (`untrusted-account`) quand elle ne peut pas dire quel compte elle utilise (un jeton d'application
   n'en a pas, ou sa lecture a échoué), parce que le lancement suivant ne retrouverait pas ce qu'elle crée : rien n'est créé tant qu'elle ne le peut pas. Elle lit le jalon en préparation : un jalon
   qui ne peut pas être lu n'est pas un projet qui n'en a pas, et la commande refuse (`milestone-unreadable`) au lieu de créer un ticket qui n'atterrit dans aucun. Puis elle crée **un bug** : par
   `workflow-cli.sh create-ticket`, donc les règles de création des tickets s'appliquent comme à tout ticket, avec `--complexity bug` (la règle par défaut du projet dispense un bug de page SRS, donc
   aucune échappatoire n'est utilisée, et aucune de celles que l'environnement pourrait porter n'atteint les scripts), dans ce jalon (le jalon actif de la ligne de travail ; le ticket n'en a pas quand
   le projet n'en a pas, et la réponse le dit). Un projet dont la porte des tickets ne dispense pas un bug est refusé (`ticket-gate`) : la réponse nomme `sf srs ticket-gate status`, la porte est celle
   du développeur, et relancer la commande ne change rien. Toute autre fin de la création qui n'a pas donné le numéro du ticket n'est pas « rien n'a été créé » : la commande cherche le ticket de son
   propre compte et, quand elle le trouve, y écrit ce que ce lancement ajoute, ou ne l'affirme pas ; quand la recherche ne le renvoie pas, la réponse dit que le ticket peut exister.
6. Un lancement qui a créé un ticket cherche de nouveau, jusqu'à ce que la recherche renvoie le ticket qu'il a créé (toutes les 2 secondes, 30 secondes au plus). Un lancement concurrent a pu en créer
   un autre : parmi les tickets ouverts qui listent les avis, le plus ancien reste (par date de création, puis par numéro). Quand ce n'est pas le ticket de ce lancement, il ferme son **propre** ticket
   comme doublon du plus ancien, avec un commentaire, et seulement alors : quand il a vu sa création répondre avec le numéro, quand le ticket contient **exactement le corps que ce lancement a écrit**
   (une ligne tapée n'importe où dedans, dans le bloc généré aussi, ou un avis qu'un autre lancement y a ajouté, le fait rester), et quand ce que ce lancement y a listé est dans le ticket plus ancien,
   qui est écrit puis relu. Il relit son ticket une fois, juste avant la fermeture, et un ticket qui a changé entre-temps reste ouvert. Un `gh` qui n'a pas `--duplicate-of` le ferme avec le
   commentaire, dans le même appel, comme non planifié, et un avertissement le dit. Quand la fermeture échoue, ou que l'une de ces conditions n'est pas remplie, les deux tickets restent ouverts : la
   réponse nomme celui qui reste ouvert et dit pourquoi, et un lancement suivant ne termine pas le travail. Quand le ticket de ce lancement a été fermé entre-temps, l'avertissement dit seulement cela,
   et la réponse est le ticket plus ancien. Quand le ticket n'est pas renvoyé en 30 secondes, la réponse le dit et le ticket reste : rien n'est deviné.
7. Enfin, pour le ticket qu'il a créé ou réutilisé, il lit la colonne du tableau (`status --json` de l'adaptateur) et dit dans `fixUnderWay` si le ticket est « In progress » ou au-delà, avant la
   dernière colonne, dans l'ordre de `workflow.statuses` : quelqu'un livre alors déjà le correctif, et il ne fallait qu'ajouter la demande de fusion. Un ticket ouvert dans la dernière colonne alors
   que la vérification est toujours en rouge n'est livré par personne : c'est `false`. Une colonne que le workflow ne nomme pas, ou un tableau qui ne se lit pas en entier (GitHub a répondu des erreurs
   et aucun statut du tableau), laisse la valeur à `null`, avec un avertissement pour le second, et le ticket est lu avant que quiconque commence un correctif.

### Qui le corrige

La skill de workflow d'un projet le dit dans `reference/shared-blocker.md`, vers laquelle ses documents de statut renvoient quand une vérification est en rouge :

- **Avec la délégation `allowed`**, la session ne demande rien au développeur. Elle relance la commande juste avant de commencer, passe le ticket à « In progress », route le correctif
  (`sf agents route --task bug-fix --ticket <n> --record`) et démarre cet agent dans son propre worktree. Un ticket que `fixUnderWay` dit en cours n'est pas délégué une seconde fois.
- **La base du correctif** est celle de la demande de fusion bloquée, délégué ou non, ou, pour une demande de fusion de livraison de version (sa base est la branche de publication, qu'aucun correctif
  ne vise), sa branche de tête. Le worktree en est tiré, et la demande de fusion du correctif la vise (`create-pr <ticket> --draft --base <base>`). Quand ce n'est pas la branche de travail, le ticket
  du correctif est d'abord mis sur cette ligne (`workflow-cli.sh milestone assign` pour une ligne de version ou de jalon, le label du flux pour une ligne de flux) : le ticket est créé dans le jalon en
  préparation, et la garde de « Done » refuse une fusion dans une autre ligne. Quand `base-branch <ticket>` affiche encore une autre branche (une branche de version sans numéro, un outil de tickets
  sans jalons), la session s'arrête et demande.
- **Un agent délégué** qui rencontre le blocage ne le corrige pas dans sa demande de fusion et ne le délègue pas. Sur un `split`, il ne corrige que ses propres avis. Son compte rendu nomme le ticket,
  et ajoute `blocker=<ticket>` à sa [ligne `SF-DELEGATION`](./sf-agents.md#un-blocage-partage-n-est-pas-un-echec) quand ce blocage seul l'empêche de satisfaire sa vérification.
- **Avec la délégation `declined`**, ou sur un hôte qui ne sait pas déléguer, la session dit au développeur qu'elle construit le correctif elle-même et quand, et le dit dans le ticket.

Pour que l'affirmation d'un délégué soit vérifiée et non crue sur parole, la commande écrit dans le répertoire Git commun du clone (`saasfoundry/shared-blockers.jsonl`). Un lancement qui a créé ou
réutilisé un ticket écrit une ligne : le ticket, la demande de fusion, le verdict (`shared` ou `split`), les tickets que la demande de fusion livre (celui que nomme sa branche, et ceux qu'un mot-clé
de fermeture nomme ; `Part of` ne ferme rien) et l'heure à laquelle le lancement a commencé à lire. Un lancement qui établit autre chose que `shared` pour une demande de fusion écrit une ligne qui le
dit de la demande de fusion seule, sans ticket : un `split`, un `own`, une vérification que plus aucun avis ne bloque (une exécution de la vérification a réussi, ou son rapport ne bloque sur aucun),
ou une demande de fusion qui change ce qui est vérifié (le scan ou sa déclaration), ce qui ne laisse plus rien pour vérifier l'excuse. Un lancement qui n'établit rien n'écrit rien : une autre
vérification, une limite de débit, pas de réseau, une vérification encore en cours, annulée ou ignorée, un rapport illisible. Pour chaque demande de fusion, c'est la dernière ligne qui compte, selon
l'heure à laquelle son lancement a commencé à lire : un lancement lent qui se termine après un plus récent ne le défait pas. Une simulation n'écrit rien, un outil qui n'a rien enregistré n'ajoute
aucun ticket, et une ligne impossible à écrire est un avertissement de la réponse, jamais un échec de la commande.

### Le ticket

Le corps contient un seul bloc généré, entre deux marqueurs de commentaire HTML. Une personne écrit autour : ce qui précède et suit les marqueurs n'est jamais touché, et ce qui est entre eux est
réécrit. Le texte généré est en anglais, comme tout ticket de ce projet (`Blocked pull requests` et `Earlier tickets` sont ses deux intertitres).

| Partie                 | Ce qu'elle contient                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Un tableau             | Une ligne par avis et par emplacement : l'avis, le paquet ou module, sa version, la version corrigée, la surface et l'emplacement      |
| Une ligne de marqueur  | `<!-- sf-security-advisory: <id> -->`, seule sur sa ligne : ce que la recherche reconnaît, et seulement une ligne entière, à la lettre |
| Pull requests bloquées | Les pull requests dont le check a échoué à cause de ce blocage, chacune une fois                                                       |
| Tickets précédents     | Les tickets fermés qui listaient l'un des avis, chacun marqué fermé                                                                    |

Un avis est reconnu par son identifiant, exactement : `GHSA-1` n'est pas `GHSA-12`. Un ticket contient 200 avis au plus ; au-delà, ou avec un corps plus grand que GitHub n'en accepte, la réponse est
`refused` et rien n'est écrit.

Le bloc est celui qu'une personne laisse. Un marqueur de fin ferme le marqueur de début le plus proche avant lui, jamais un marqueur de début situé de l'autre côté d'un autre : un marqueur de début
dont une personne a retiré la fin est du texte simple, et le texte qui le suit n'est jamais réécrit ; un marqueur dans un bloc de code délimité est une citation, et n'ouvre, ne ferme ni ne liste rien.
Un corps qui contient plus d'un bloc est refusé (`ambiguous-block`) : on ne peut pas dire lequel est celui du ticket, donc rien n'est écrit, et un corps qui contient la ligne de marqueur d'un avis et
aucun bloc qu'on puisse lire est refusé de la même façon. Quand un bloc est écrit après un corps qui se termine dans un bloc de code, ce bloc de code est fermé d'abord.

### Quels tickets comptent

Une ligne de marqueur est du texte que n'importe qui peut taper dans une issue d'un dépôt public : deux choses doivent donc être vraies. D'abord, le marqueur ne compte que **dans un bloc généré** :
une ligne de marqueur collée dans un ticket qui parle d'autre chose (un exemple de documentation, une citation) n'en fait pas le ticket d'un blocage, et ce ticket n'est jamais réécrit. Ensuite, son
auteur doit pouvoir écrire dans le dépôt : `OWNER`, `MEMBER` ou `COLLABORATOR`. Une association ne prouve pas l'accès en écriture, puisqu'un membre d'une organisation ou un collaborateur peut n'avoir
que la lecture. Quand l'adaptateur a pu lire la permission de l'auteur, c'est donc elle qui décide (`admin`, `maintain` et `write` comptent, `triage`, `read` et `none` non, et elle ne peut jamais
faire d'un inconnu un mainteneur) ; quand il n'a pas pu, un `OWNER` tient, et un `MEMBER` ou un `COLLABORATOR` est **lu et lié, jamais écrit** : un ticket d'un tel auteur dans lequel ce lancement
écrirait fait échouer la recherche (`search-failed`) avant toute écriture, puisqu'une association seule ne prouve pas que son auteur peut écrire.

L'adaptateur écarte les tickets de tout autre avant qu'aucune limite ne s'applique : ils sont comptés et listés par numéro et par auteur, jamais transportés, pour que quelques centaines d'issues
écrites par des inconnus ne cachent pas le ticket cherché, ni n'arrêtent la commande. Ils sont listés dans `ignored` et ne servent à rien : ils ne sont pas réutilisés, n'empêchent pas la création d'un
ticket, ne sont pas liés, et ne sont jamais le ticket précédent qui ferme celui de ce lancement. L'unique exception est un ticket du compte que la commande utilise, qui est gardé entier : quand le
dépôt ne croit pas ce compte (un compte d'automatisation que GitHub ne déclare pas comme collaborateur), le ticket qu'il a créé ne serait jamais retrouvé, et chaque pull request en créerait un de
plus. La commande avertit après une création que le lancement suivant ne retrouvera pas le ticket, et refuse avant d'en créer un autre (`untrusted-account`). Elle refuse de la même façon quand elle ne
peut pas dire quel compte elle utilise : ce n'est pas « aucun compte », et rien n'est créé tant qu'elle ne le peut pas.

Ce que dit un rapport n'est pas fiable non plus. L'identifiant d'un avis doit être celui d'un avis (lettres, chiffres, `.`, `_`, `:` et `-`, 64 caractères au plus, sans `--`), sinon le lancement
entier est refusé (`invalid-advisory`) et rien n'est créé. C'est le seul texte du rapport qui atteint un titre ou un marqueur. Un paquet, une version, une surface et un emplacement sont nettoyés comme
tout texte de la sortie, voient `<`, `>`, `|`, une barre oblique inverse et un accent grave remplacés, et sont écrits dans un bloc de code en ligne : ni mention, ni référence, ni lien, ni commentaire
d'un rapport n'agit dans le ticket.

### Les résultats

| `outcome`      | Sortie | Ce qui s'est passé                                                                                                                               |
| -------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `created`      | `0`    | Aucun ticket ouvert d'un mainteneur ne listait les avis : un bug a été créé, et `ticket` est son numéro                                          |
| `reused`       | `0`    | Un ticket ouvert listait déjà l'un d'eux : `ticket` est ce ticket, et `added` est ce que ce lancement y a mis                                    |
| `would-create` | `0`    | `--dry-run` : ce que ferait `created`                                                                                                            |
| `would-reuse`  | `0`    | `--dry-run` : ce que ferait `reused`                                                                                                             |
| `not-shared`   | `0`    | Le check n'est pas un blocage partagé (`own`, `not-scan`, `not-classified`) : il n'y a rien à déposer, et `reason` dit pourquoi                  |
| `unsupported`  | `2`    | L'outil de tickets ne peut pas le faire : rien n'a été créé, `missing` dit quelles commandes, `advisories` liste ce qu'il faut déposer à la main |
| `refused`      | `2`    | Une règle de la commande dit non : rien n'a été créé, et le message dit quand un ticket a été écrit avant que la règle s'applique                |
| `failed`       | `1`    | Un appel à l'outil de tickets a échoué : le message dit quel ticket a été créé ou écrit avant                                                    |

| `reason`                | Résultat      | Pourquoi                                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-ticket-tool`        | `unsupported` | Le projet n'a pas d'outil de tickets (`workflow.tool`), ou `none`                                                                                                                                                                                                                                                                                     |
| `adapter-not-installed` | `unsupported` | L'adaptateur de l'outil de tickets, ou le script de workflow qui applique les règles de création, n'est pas installé : lancez `sf update`                                                                                                                                                                                                             |
| `no-contract`           | `unsupported` | L'adaptateur ne déclare aucun contrat : il n'a pas de commande `capabilities`                                                                                                                                                                                                                                                                         |
| `adapter-unreadable`    | `unsupported` | L'adaptateur déclare un contrat que cette commande ne sait pas lire                                                                                                                                                                                                                                                                                   |
| `missing-capability`    | `unsupported` | L'adaptateur ne déclare pas `find-or-create`, ou une commande de tickets que le flux envoie                                                                                                                                                                                                                                                           |
| `search-incomplete`     | `refused`     | Le ticket cherché pourrait manquer dans la réponse de l'outil de tickets. Sur GitHub : il liste plus d'issues ouvertes que la commande n'en lit (quarante pages de cent). Avec Jira : le plus souvent, une création précédente n'a pas eu de réponse et la recherche peut ne pas encore renvoyer ce ticket ; attendez quelques minutes, puis relancez |
| `invalid-advisory`      | `refused`     | Un avis du rapport a un identifiant qui n'est pas celui d'un avis                                                                                                                                                                                                                                                                                     |
| `too-many-advisories`   | `refused`     | Plus d'avis qu'un ticket n'en contient (200), ou un corps trop grand pour l'outil de tickets                                                                                                                                                                                                                                                          |
| `ticket-full`           | `refused`     | Le ticket à réutiliser ne peut pas contenir ce que ce lancement y ajouterait                                                                                                                                                                                                                                                                          |
| `ambiguous-block`       | `refused`     | Un ticket contient le marqueur d'un avis et pas un seul bloc généré que la commande sache lire (deux, ou abîmé) : aucun ticket n'est créé à côté                                                                                                                                                                                                      |
| `ticket-locked`         | `refused`     | Jira seulement : la description du ticket contient ce qui ne peut pas être réécrit, et le message le nomme (voir [avec Jira](#avec-jira)). Rien n'est écrit, et aucun autre ticket n'est créé                                                                                                                                                         |
| `untrusted-account`     | `refused`     | Le compte de la commande ne peut pas être dit, ou un ticket qu'il a créé pour ces avis existe et le dépôt ne croit pas son auteur                                                                                                                                                                                                                     |
| `ticket-gate`           | `refused`     | Les règles de création ont refusé le bug (la porte des tickets SRS) : le développeur décide, et relancer ne change rien                                                                                                                                                                                                                               |
| `milestone-unreadable`  | `refused`     | Le jalon en préparation n'a pas pu être lu : ce n'est pas un projet qui n'en a pas, donc aucun ticket n'est créé                                                                                                                                                                                                                                      |
| `search-failed`         | `failed`      | L'outil de tickets n'a pas pu être interrogé, un ticket n'a pas pu être lu, ou la permission de l'auteur d'un ticket à écrire n'est pas connue                                                                                                                                                                                                        |
| `create-failed`         | `failed`      | Le ticket n'a pas pu être créé, ou sa création n'a pas répondu et la recherche ne le renvoie pas : il peut exister (le message le dit)                                                                                                                                                                                                                |
| `write-failed`          | `failed`      | Un ticket n'a pas pu être mis à jour ou fermé, ne contenait pas ce qui a été écrit après trois essais, ou a été fermé pendant que ce lancement y écrivait                                                                                                                                                                                             |

Pour `not-shared`, `reason` est celle de `sf security classify`, ou `own`.

### L'outil de tickets

La recherche et le marqueur passent par l'adaptateur de l'outil de tickets, comme une capacité optionnelle que `capabilities --json` déclare : `find-or-create`, avec deux commandes, `find-tickets`
(les tickets dont le corps contient un texte, dans l'état demandé : `--state open`, lu par curseur, `closed` ou `all`, lus par page de la liste, ou un ticket lu à neuf) et `close-duplicate`. La
commande a aussi besoin des commandes de la capacité `ticket` : `create-ticket`, `edit-ticket` et `comment`.

`find-tickets` répond le compte qu'il utilise, les tickets des auteurs que le dépôt croit (avec l'auteur, l'association et la permission de chacun) et, pour les autres, seulement un compte et une
courte liste de numéros et d'auteurs. Il lit la permission d'un auteur une fois, jamais pour un propriétaire, et pour vingt auteurs au plus. Rien d'une issue n'est jamais passé à une commande comme
argument : un corps de n'importe quelle taille, ou des centaines d'issues, ne peuvent donc pas l'arrêter. Lu pour un seul ticket avec `--with-edits`, il répond aussi l'historique des enregistrements
de son corps que la forge garde (l'heure et le corps entier de chacun, et aucun compte), ou `null` quand la forge n'en donne aucun. `close-duplicate` ferme un ticket comme doublon d'un autre, et
refuse un ticket comme son propre doublon ; un `gh` plus ancien que `--duplicate-of` reçoit une seule fermeture comme non planifié, avec le commentaire dans le même appel, et dit de quelle façon il a
fermé.

| Outil de tickets  | Ce qu'il fait                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-projects` | Déclare `find-or-create` : la commande dépose le blocage                                                                                          |
| Jira              | Déclare `find-or-create` : la commande dépose le blocage. Voir [avec Jira](#avec-jira)                                                            |
| Linear, Notion    | Leurs adaptateurs ne déclarent aucun contrat aujourd'hui : la réponse est `unsupported` (`no-contract`), rien n'est créé, et les avis sont listés |

#### Avec Jira

Les tickets sont dans Jira et les pull requests restent sur GitHub : un ticket est une clé (`PROJ-41`), et un numéro est toujours une pull request. `Resolves #41` dans une pull request n'y nomme aucun
ticket ; `Resolves PROJ-41` en nomme un. Les décisions sont celles décrites plus haut, avec ces différences :

- **Quels tickets comptent.** Jira ne donne pas le droit d'écriture de chaque auteur. Le ticket de tout compte Atlassian compte, celui d'un client d'un centre de services ne compte pas.
- **La recherche peut avoir du retard.** La recherche de Jira renvoie un nouveau ticket après quelques secondes, parfois plus. Les tickets que ce clone a créés dans la dernière heure sont toujours
  trouvés. Après une création, la commande attend que la recherche renvoie son propre ticket, l'interroge encore une fois 5 secondes plus tard, et garde le ticket le plus ancien quand un autre
  lancement en a créé un. Un double devient improbable, pas impossible : la recherche peut renvoyer votre ticket avant celui que le lancement d'un collègue a créé juste avant, et rien ne le dit alors
  à la commande. Quand la recherche ne renvoie pas son propre ticket en 30 secondes, un avertissement dit que la vérification n'a pas pu se faire. Deux tickets peuvent alors rester ouverts : le
  lancement suivant utilise le plus ancien et nomme l'autre dans `others`.
- **Ce qu'une personne écrit autour du bloc est gardé.** La commande relit le ticket juste avant d'écrire, et recommence quand quelqu'un l'a modifié. Deux textes peuvent tout de même être perdus : un
  texte saisi **entre les deux marqueurs**, que l'écriture suivante retire sans avertissement, et un texte enregistré dans l'instant qui sépare cette dernière lecture de l'écriture.
- **Certains contenus verrouillent une description.** La commande ne réécrit pas une description qui contient une image ou un fichier, un lien intelligent (l'éditeur de Jira en fait un d'une adresse
  collée), un tableau, une date, un statut, une mention, un panneau, un emoji du site, une liste de tâches ou de décisions, un bloc à déplier, des colonnes ou une macro (`ticket-locked`, et le message
  nomme ce qu'elle a trouvé) : ajoutez à la main ce que dit le message, ou déplacez ce contenu dans un commentaire et relancez la commande.
- **Un doublon** reçoit un commentaire et passe à Done, par les statuts intermédiaires quand le workflow n'a pas de transition directe. La raison est dans la trace de ce déplacement, et la résolution
  Jira n'est pas écrite. La commande ne ferme qu'un ticket que personne n'a commencé, tant que l'autre est ouvert. Elle relit les deux juste avant chaque déplacement ; quelqu'un qui commence le
  ticket, ou ferme l'autre, dans l'instant entre cette lecture et le déplacement n'est pas vu. Quand elle s'arrête là, elle dit ce qu'elle a envoyé et ce qu'il faut défaire.
  `jira-cli.sh close-duplicate`, relancé dans le même clone, termine une fermeture interrompue, sauf si le ticket a changé depuis : il dit alors quoi faire à la main.
- **Aucun jalon** n'est posé : `milestone` vaut `null`, et un avertissement le dit.

### La réponse

`--json` affiche ce document. Il est versionné : dans `securityTicketVersion` 1, une clé n'est jamais renommée ni ne change de sens, et un résultat ou une raison n'est jamais retiré. Les clés sont
toujours là, dans cet ordre. La sortie lisible est les mêmes faits sur quelques lignes.

| Clé                     | Valeur                                                                                                                                                                       |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `securityTicketVersion` | `1`                                                                                                                                                                          |
| `pullRequest`           | La pull request demandée                                                                                                                                                     |
| `check`                 | Le check tel qu'il a été demandé, nettoyé et coupé à 200 caractères                                                                                                          |
| `dryRun`                | `true` pour `--dry-run`                                                                                                                                                      |
| `outcome`               | L'un des résultats ci-dessus                                                                                                                                                 |
| `reason`                | Pourquoi, pour `not-shared`, `unsupported`, `refused` et `failed` ; `null` pour les autres                                                                                   |
| `message`               | Ce qu'il faut faire, en une phrase que la commande a écrite : aucun mot du rapport n'y figure                                                                                |
| `verdict`               | Le verdict de `sf security classify`                                                                                                                                         |
| `ticket`                | Le numéro du ticket à lire et à corriger (sa clé, en texte, là où les tickets ont des clés : `"PROJ-41"`), ou `null` quand il n'y en a pas : ni adresse, ni compte, ni dépôt |
| `ticketStatus`          | La colonne du tableau où est `ticket` ; `null` quand il n'est dans aucune, qu'elle n'a pas pu être lue, ou qu'aucun ticket n'a été traité                                    |
| `fixUnderWay`           | `true` d'« In progress » à l'avant-dernière colonne, `false` avant, dans la dernière ou sans colonne, `null` si on ne sait pas                                               |
| `milestone`             | Le jalon dans lequel un ticket créé a été mis ; `null` quand il n'a pas été créé, ou que le projet n'en prépare aucun                                                        |
| `added`                 | `{ advisories, pullRequest }` : les identifiants que ce lancement a ajoutés au ticket, et s'il a ajouté la pull request à sa liste                                           |
| `linked`                | Les tickets fermés que le ticket créé lie, du plus récent au plus ancien, aucun rouvert                                                                                      |
| `duplicate`             | `{ closed, of }` quand ce lancement a fermé le ticket qu'il a créé comme doublon d'un plus ancien, sinon `null`                                                              |
| `others`                | Les autres tickets ouverts d'un mainteneur qui listent l'un des avis : laissés ouverts et non touchés, et celui de ce lancement qu'il a gardé                                |
| `ignored`               | `{ ticket, reason }` des tickets qui portent un marqueur et dont l'auteur ne peut pas écrire dans le dépôt (`author-not-maintainer`)                                         |
| `advisories`            | Les avis partagés : `id`, `package`, `version`, `fixedVersion`, `surface` et `location` de chacun                                                                            |
| `missing`               | Les commandes qui manquent à l'outil de tickets, pour `unsupported`                                                                                                          |
| `warnings`              | Ce qui n'est pas comme il faut et que le résultat ne dit pas : un ticket que la recherche n'a pas renvoyé, un texte remplacé par une écriture                                |

```json
{
  "securityTicketVersion": 1,
  "pullRequest": 12,
  "check": "Dependency security / Dependency security",
  "dryRun": false,
  "outcome": "created",
  "reason": null,
  "message": "Created #41 for 1 advisory; pull request #12 is listed in it.",
  "verdict": "shared",
  "ticket": 41,
  "ticketStatus": "Backlog",
  "fixUnderWay": false,
  "milestone": "v1.6.0",
  "added": { "advisories": ["GHSA-cccc-2222-dddd"], "pullRequest": true },
  "linked": [37],
  "duplicate": null,
  "others": [],
  "ignored": [],
  "advisories": [
    {
      "id": "GHSA-cccc-2222-dddd",
      "package": "semver",
      "version": "7.5.1",
      "fixedVersion": "7.5.2",
      "surface": "shipped-runtime",
      "location": "api"
    }
  ],
  "missing": [],
  "warnings": []
}
```

Le `message` est écrit en anglais, dans toutes les langues de la documentation : c'est un texte que lit un agent, et il ne change pas avec la langue de la page.

Chaque mot venu du rapport, du diff ou du check arrive dans la sortie avec chaque caractère auquel un terminal obéit remplacé par `?`. La sortie ne contient ni adresse, ni compte, ni nom de dépôt.

### Codes de sortie

| Code | Signification                                                                                                                                                                                              |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Une réponse a été donnée : un ticket a été créé ou réutilisé (ou le serait, avec `--dry-run`), ou le check n'est pas un blocage partagé                                                                    |
| `1`  | La commande est inutilisable (pas de `.saasfoundry.json`, un `--pr` qui n'est pas le numéro d'une pull request, un `--check` vide ou de plus de 500 caractères), ou un appel à l'outil de tickets a échoué |
| `2`  | L'outil de tickets ne peut pas le faire, ou une règle dit non : `unsupported` et `refused`. Rien n'a été créé ; le message dit quand un ticket a été écrit avant que la règle s'applique                   |

Avec `--json`, une commande inutilisable affiche une ligne, `{ "securityTicketVersion": 1, "error": "<ce qui ne va pas>" }`, et sort avec 1 ; un lecteur la distingue d'une réponse par la clé `error`.
Sans `--json`, elle affiche `Error: <ce qui ne va pas>` sur la sortie d'erreur.

## `sf security unblock`

Une fois prête la pull request qui corrige un blocage partagé, la session dit au développeur ce que son merge débloque, et après le merge elle vérifie que c'est arrivé. `list` est la lecture avant le
merge, `verify` celle d'après. Aucune des deux ne merge, ne pousse, ne relance, ne ferme ni ne rouvre quoi que ce soit : le merge revient au développeur.

| Option              | Description                                                                                            | Défaut      |
| ------------------- | ------------------------------------------------------------------------------------------------------ | ----------- |
| `--ticket <ticket>` | Le ticket du blocage partagé, tel que `sf security ticket` l'a écrit : son numéro, ou sa clé avec Jira | obligatoire |
| `--fix <numéro>`    | La pull request qui le corrige                                                                         | obligatoire |
| `--dry-run`         | `verify` seulement : dire ce qui serait consigné, sans rien écrire                                     | -           |
| `--json`            | Imprimer la réponse versionnée comme un seul document JSON                                             | -           |

Les deux lisent le ticket et les pull requests qu'il liste. Le ticket ne sert que si son auteur peut écrire dans le dépôt, et `--fix` que si sa branche ou un mot-clé de fermeture nomme le ticket et
qu'elle ne vient pas d'un fork. `verify` écrit dans le ticket. Aucune des deux commandes ne fait partie de celles que le harness autorise sans demander.

### Avant le merge

`list` ne répond `ready` que lorsque le correctif est ouvert, sorti du brouillon et fusionnable, que chaque check de contrôle déclaré a un run qui passe sur sa tête, et que la vérification qu'applique
`ready-pr` est verte sur cette tête (`local-ci-gate`, qui ne change rien). Le correctif est relu à la fin : il doit toujours être ouvert, sorti du brouillon et fusionnable, à la même tête et vers la
même base. Sinon la réponse est `not-ready`, avec la raison.

Quand il est prêt, `message` est ce que la session dit au développeur : `merge #20, it unblocks #12, #14.`, les pull requests étant celles que le ticket liste. Un check en échec n'est le blocage du
ticket que si le ticket liste ce qui le bloque : l'avis, pour le même paquet, la même version et le même emplacement. Une pull request dont le dernier rapport ne peut pas être lu reste dans le
message, avec une note disant qu'un autre blocage qui lui serait propre n'est pas écarté. Le message est une prévision : seul `verify` montre qu'une pull request est débloquée.

| État             | Dans le message | Signification                                                                                                    |
| ---------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| `will-unblock`   | oui             | Chaque check de contrôle déclaré a un verdict, et ce qui échoue est ce que le ticket liste                       |
| `other-base`     | non             | Elle vise une autre branche que le correctif : cette branche a elle aussi besoin du correctif                    |
| `conflicting`    | non             | Elle est en conflit avec sa base : GitHub n'y lance aucun workflow `pull_request`                                |
| `own-advisories` | non             | Autre chose que ce que le ticket liste la bloque aussi : un avis, ou le même dans un autre paquet ou dossier     |
| `no-verdict`     | non             | Un check de contrôle déclaré n'a aucun run sur sa tête, ou un run en cours, annulé ou sauté : `needs` dit lequel |
| `already-green`  | non             | Son dernier contrôle passe déjà                                                                                  |
| `closed`         | non             | Fermée sans merge depuis                                                                                         |
| `merged`         | non             | Mergée depuis                                                                                                    |
| `unknown`        | non             | Elle n'a pas pu être lue (limite de débit, pas de réseau) : relancez la commande                                 |

Une pull request de release, dont la branche de tête est la base du correctif, est atteinte par le merge et n'est pas `other-base`.

### Après le merge

Un run vert ne prouve rien à lui seul. GitHub exécute un workflow `pull_request` sur le commit de merge de la pull request dans sa base, l'une et l'autre telles qu'elles étaient à l'événement, et
relancer un run reprend le même commit : une relance n'apporte jamais le correctif. Un run ne compte donc que lorsqu'il est prouvé qu'il contient le correctif, de l'une de ces deux façons :

- la tête de la pull request contient le merge du correctif : alors tout run sur cette tête le contient, y compris un run `workflow_dispatch` sur la branche (la façon dont un projet lance ses checks
  tant qu'une pull request est en brouillon) ;
- le journal d'un run `pull_request` nomme le commit de merge qu'il a extrait (`+<sha>:refs/remotes/pull/<n>/merge`), ce commit est le merge de la tête actuelle dans une base qui contient le
  correctif, et la branche que vise la pull request contient cette base : redirigée depuis, rien ne l'a contrôlée sur la nouvelle, même si celle-ci contient aussi le correctif.

Tout le reste ne compte pour rien, un run vert compris. Une pull request sans un tel run est `needs-new-run` : sa branche reprend la base (`gh pr update-branch <n>`), ce qui démarre un nouveau run.
`verify` ne le fait pas : une branche que la session ne livre pas est celle de quelqu'un d'autre, on demande donc d'abord au développeur, et un fork est mis à jour par son auteur. Une pull request en
conflit avec sa base ne peut pas être mise à jour ainsi, et `needs` le dit.

Chaque check de contrôle déclaré doit le montrer : un check sans run sur la tête laisse la pull request non `green`. Les runs d'un check sont lus du plus récent au plus ancien. Un run encore en cours
est la réponse (`pending`), un run annulé ou sauté est passé, et le premier dont il est prouvé qu'il contient le correctif est la réponse. Un run en échec plus récent n'est jamais passé au profit d'un
ancien run vert : s'il n'est pas prouvé qu'il contient le correctif, aucun ancien vert ne compte, et si son journal ne peut être lu il est `red`. Un run réussi plus récent dont le journal ne peut être
lu ne masque aucun ancien run vert prouvé. Un run en échec plus ancien qu'un run réussi n'a pas le dernier mot : si son journal ne peut être lu il n'est jamais `red`, et le check est `unknown` ou
`needs-new-run`.

| État            | Débloquée | Signification                                                                               |
| --------------- | --------- | ------------------------------------------------------------------------------------------- |
| `green`         | oui       | Chaque check de contrôle a un run qui contient le correctif et passe                        |
| `blocked`       | non       | Un run qui contient le correctif échoue sur un avis, qui est nommé                          |
| `red`           | non       | Un run échoue et aucun avis ne peut lui être nommé : aucun dans son rapport, ou rien de lu  |
| `pending`       | non       | Un run est encore en cours                                                                  |
| `no-verdict`    | non       | Sa tête contient le correctif, et le run a été annulé ou sauté                              |
| `needs-new-run` | non       | Un check de contrôle n'a aucun run dont il soit prouvé qu'il contient le correctif          |
| `conflicting`   | non       | Elle est en conflit avec sa base : GitHub ne fait pas de commit de merge, donc aucun run    |
| `other-base`    | non       | Sa base ne contient pas le correctif                                                        |
| `closed`        | non       | Fermée sans merge depuis                                                                    |
| `merged`        | non       | Mergée depuis                                                                               |
| `unknown`       | non       | Une lecture a échoué, ou le journal qui prouverait un run réussi a disparu : jamais comptée |

Avec plusieurs checks de contrôle, une pull request est `green` quand tous le sont. Deux limites : `verify` lit ce que le contrôle a dit et ne regarde pas si la pull request a modifié le contrôle
lui-même, ce dont sa relecture est chargée ; et GitHub ne garde les journaux et le rapport d'un run qu'un temps limité, après quoi un nouveau run est nécessaire.

### La trace dans le ticket

`verify` écrit dans le ticket un second bloc généré, une ligne par pull request que le ticket liste, avec la tête à laquelle elle a été lue. Le texte autour n'est jamais touché. Un second lancement
sur les mêmes faits ne change rien (aucune date n'est écrite). Une ligne est remplacée par ce qu'un lancement suivant lit, à deux exceptions près : une pull request illisible ne retire aucune ligne,
et une ligne `green` survit à une lecture manquée, à un merge ou à une fermeture de la tête même à laquelle elle a été prouvée. Tout autre état, et toute autre tête, la remplacent. La trace est écrite
que le ticket soit encore ouvert ou que le merge l'ait fermé, avec les lectures et les reprises de `sf security ticket`, et seulement quand on sait que l'auteur du ticket peut écrire.

```markdown
<!-- sf-security-unblock:begin -->

## After the fix

Fix: #20, merged into `develop`. Written by `sf security unblock verify`: write your own text outside the two markers, what is between them is rewritten.

| Pull request | State         | Head           | Scan run | Still blocking |
| ------------ | ------------- | -------------- | -------- | -------------- |
| #12          | green         | `222222222222` | 1201     | -              |
| #14          | needs-new-run | `444444444444` | -        | -              |

<!-- sf-security-unblock:end -->
```

### Les résultats

| `outcome`     | Sortie | Étape    | Ce qui s'est passé                                                      |
| ------------- | ------ | -------- | ----------------------------------------------------------------------- |
| `ready`       | `0`    | `list`   | Le correctif est vert : `message` est ce qu'il faut dire au développeur |
| `not-ready`   | `0`    | `list`   | Ne pas demander le merge pour l'instant : `reason` dit pourquoi         |
| `merged`      | `0`    | `list`   | Le correctif est déjà mergé : lancer `verify`                           |
| `evaluated`   | `0`    | `verify` | Chaque pull request a été lue, et le ticket porte la trace              |
| `not-merged`  | `0`    | `verify` | Le correctif n'est pas encore mergé                                     |
| `refused`     | `2`    | les deux | Une règle dit non, et rien n'a été écrit                                |
| `unsupported` | `2`    | les deux | La forge ou l'outil de tickets ne peut pas le faire                     |
| `failed`      | `1`    | les deux | Un appel a échoué                                                       |

| `reason`                | Résultat      | Pourquoi                                                                                                                                                                                      |
| ----------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fix-closed`            | `not-ready`   | Le correctif est fermé sans merge                                                                                                                                                             |
| `fix-draft`             | `not-ready`   | Le correctif est encore en brouillon : `ready-pr` vient d'abord                                                                                                                               |
| `fix-conflicting`       | `not-ready`   | Le correctif est en conflit avec sa base                                                                                                                                                      |
| `mergeability-unknown`  | `not-ready`   | GitHub n'a pas encore calculé s'il peut être mergé : relancez la commande                                                                                                                     |
| `scan-not-run`          | `not-ready`   | Un check de contrôle déclaré n'a aucun verdict sur sa tête                                                                                                                                    |
| `scan-pending`          | `not-ready`   | Le contrôle tourne encore sur sa tête                                                                                                                                                         |
| `scan-red`              | `not-ready`   | Le contrôle échoue sur sa tête                                                                                                                                                                |
| `gate-red`              | `not-ready`   | La vérification qu'applique `ready-pr` n'est pas verte : `workflow-cli.sh local-ci-gate` dit pourquoi                                                                                         |
| `gate-unavailable`      | `not-ready`   | Cette vérification ne peut pas tourner ici (worktree délégué, pas de script de workflow)                                                                                                      |
| `head-moved`            | `not-ready`   | Le correctif a été poussé pendant sa lecture                                                                                                                                                  |
| `base-changed`          | `not-ready`   | Le correctif a été redirigé vers une autre base pendant sa lecture                                                                                                                            |
| `no-scan-declared`      | `refused`     | Le projet ne déclare aucun contrôle des dépendances                                                                                                                                           |
| `declaration-invalid`   | `refused`     | La déclaration du contrôle n'est pas exploitable                                                                                                                                              |
| `no-report-declared`    | `refused`     | Elle ne nomme aucun rapport : rien ne peut dire ce qui bloque une pull request                                                                                                                |
| `not-a-blocker-ticket`  | `refused`     | Le ticket ne contient aucun bloc de blocage partagé                                                                                                                                           |
| `ticket-not-believed`   | `refused`     | Son auteur ne peut pas écrire dans le dépôt                                                                                                                                                   |
| `ambiguous-block`       | `refused`     | Il contient deux blocs générés du même genre                                                                                                                                                  |
| `ticket-locked`         | `refused`     | Jira seulement : la description du ticket contient ce qui ne peut pas être réécrit, et le message le nomme (voir [avec Jira](#avec-jira)). Rien n'est écrit, et aucun autre ticket n'est créé |
| `not-the-fix`           | `refused`     | Ni la branche de `--fix` ni un de ses mots-clés de fermeture ne nomme le ticket                                                                                                               |
| `fix-from-fork`         | `refused`     | `--fix` vient d'un fork                                                                                                                                                                       |
| `record-too-large`      | `refused`     | La trace ne tient pas dans le corps du ticket                                                                                                                                                 |
| `unsupported-forge`     | `unsupported` | Le remote `origin` ne désigne aucun dépôt GitHub                                                                                                                                              |
| `no-ticket-tool`        | `unsupported` | Le projet n'a pas d'outil de tickets                                                                                                                                                          |
| `adapter-not-installed` | `unsupported` | L'adaptateur de l'outil de tickets n'est pas installé : lancez `sf update`                                                                                                                    |
| `no-contract`           | `unsupported` | L'adaptateur ne déclare aucun contrat (Linear et Notion aujourd'hui)                                                                                                                          |
| `adapter-unreadable`    | `unsupported` | L'adaptateur déclare un contrat que cette commande ne sait pas lire                                                                                                                           |
| `missing-capability`    | `unsupported` | Il manque à l'adaptateur une commande que le déroulement envoie, comme pour `sf security ticket`                                                                                              |
| `gh-missing`            | `failed`      | La CLI GitHub (`gh`) n'est pas installée                                                                                                                                                      |
| `no-access`             | `failed`      | GitHub a refusé une lecture, ou la pull request n'y est pas                                                                                                                                   |
| `rate-limited`          | `failed`      | Limite de débit de GitHub atteinte                                                                                                                                                            |
| `no-network`            | `failed`      | GitHub est injoignable                                                                                                                                                                        |
| `forge-error`           | `failed`      | GitHub a répondu quelque chose d'illisible                                                                                                                                                    |
| `ticket-read-failed`    | `failed`      | Le ticket n'a pas pu être lu                                                                                                                                                                  |
| `ticket-write-failed`   | `failed`      | La trace n'a pas pu être écrite ; la réponse contient quand même ce qui a été lu                                                                                                              |

Une pull request illisible n'arrête pas l'étape : elle est `unknown`, avec la même raison.

### La réponse

`--json` imprime ce document. Au sein de `securityUnblockVersion` 1, une clé n'est jamais renommée ni ne change de sens, et un résultat, une raison ou un état n'est jamais retiré. Les clés sont
toujours là, dans cet ordre.

| Clé                      | Valeur                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `securityUnblockVersion` | `1`                                                                                         |
| `step`                   | `list` ou `verify`                                                                          |
| `ticket`                 | Le ticket du blocage partagé : un numéro, ou une clé en texte avec Jira                     |
| `fix`                    | La pull request qui le corrige                                                              |
| `dryRun`                 | `true` pour `verify --dry-run`                                                              |
| `outcome`                | Un des résultats ci-dessus                                                                  |
| `reason`                 | La raison, pour `not-ready`, `refused`, `unsupported` et `failed` ; `null` pour les autres  |
| `message`                | Ce qu'il faut dire au développeur, ou faire, dans des mots écrits par la commande           |
| `base`                   | La branche visée par le correctif                                                           |
| `head`                   | La tête du correctif dont parle la réponse                                                  |
| `fixCommit`              | Le commit fait par le merge du correctif (`verify`)                                         |
| `unblocks`               | Les pull requests que le merge débloque (`list`), ou qu'un run montre débloquées (`verify`) |
| `pullRequests`           | Chaque pull request que le ticket liste, le correctif à part, avec les clés ci-dessous      |
| `record`                 | `written`, `unchanged` ou `would-write` pour `verify` ; `null` quand il n'y en a pas        |
| `warnings`               | Ce qui n'est pas comme il faudrait et que le résultat ne dit pas                            |

Chaque élément de `pullRequests` contient `pullRequest`, `state`, `base`, `head` (la tête à laquelle l'état a été lu), `delivers` (les tickets qu'elle livre, ce qui dit à qui est la branche), `run`
(le run sur lequel repose l'état), `advisories` (les avis qui la bloquent encore), `reason` (pourquoi elle est `unknown` ou `red`) et `needs` (ce qu'il lui faut encore, en mots).

```json
{
  "securityUnblockVersion": 1,
  "step": "list",
  "ticket": 41,
  "fix": 20,
  "dryRun": false,
  "outcome": "ready",
  "reason": null,
  "message": "merge #20, it unblocks #12.",
  "base": "develop",
  "head": "ffffffffffffffffffffffffffffffffffffffff",
  "fixCommit": null,
  "unblocks": [12],
  "pullRequests": [
    {
      "pullRequest": 12,
      "state": "will-unblock",
      "base": "develop",
      "head": "2222222222222222222222222222222222222222",
      "delivers": [12],
      "run": 1200,
      "advisories": [],
      "reason": null,
      "needs": null
    },
    {
      "pullRequest": 13,
      "state": "other-base",
      "base": "stream/billing",
      "head": "3333333333333333333333333333333333333333",
      "delivers": [13],
      "run": null,
      "advisories": [],
      "reason": null,
      "needs": "Not unblocked by this merge: it goes into stream/billing, which needs the fix too (a sync from develop, or a fix of its own), then a new scan run."
    }
  ],
  "record": null,
  "warnings": []
}
```

Le `message` et `needs` sont écrits en anglais, dans toutes les langues de la documentation : ce sont des textes que lit un agent.

### Codes de sortie

| Code | Signification                                                                                                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Une réponse a été donnée, quoi qu'elle dise des pull requests                                                                                                        |
| `1`  | La commande est inutilisable (pas de `.saasfoundry.json`, un `--ticket` qui n'est pas un ticket du projet, un `--fix` qui n'est pas un numéro), ou un appel a échoué |
| `2`  | Une règle dit non (`refused`), ou la forge ou l'outil de tickets ne peut pas le faire (`unsupported`)                                                                |

Avec `--json`, une commande inutilisable affiche une ligne, `{ "securityUnblockVersion": 1, "error": "<ce qui ne va pas>" }`, et sort avec 1. Sans `--json`, elle affiche `Error: <ce qui ne va pas>`
sur la sortie d'erreur.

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

Chaque entrée de `checks` doit tourner sur chaque pull request. `sf security unblock` attend un verdict de chaque check déclaré : un check qu'un filtre de chemins ou une condition de branche écarte
d'une pull request ne lui en donne aucun, `list` ne donne donc pas de message de merge pour un tel correctif et `verify` ne compte pas cette pull request comme débloquée. Corrigez alors la
déclaration.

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
