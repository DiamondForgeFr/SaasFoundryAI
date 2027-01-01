# Sécurité des dépendances

SaaSFoundryAI installe un contrôle de sécurité des dépendances dans chaque projet qu'il gère. La CI du projet dit au développeur quand une dépendance a un avis de sécurité bloquant, et lequel, au lieu
d'une pull request qui passe au rouge pour une raison que personne ne peut lire.

Le contrôle trouve les écosystèmes du projet (chaque lockfile npm avec ses workspaces, chaque module Go), lance le scanner natif de chacun à une version que la politique épingle (`npm audit`,
`govulncheck`), et applique une politique qui dit ce qui bloque.

## Ce que `sf new` et `sf update` installent

| Fichier                                             | Rôle                                                                                             | À qui il appartient                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| `scripts/saasfoundry/dependency-scan.cjs`           | Le contrôle                                                                                      | La CLI : `sf update` le rafraîchit           |
| `scripts/saasfoundry/dependency-policy.cjs`         | Les règles que le contrôle applique et la façon dont la sortie d'un scanner devient des constats | La CLI : `sf update` le rafraîchit           |
| `scripts/saasfoundry/dependency-report.schema.json` | Le JSON Schema de `report.json` : ce sur quoi un outil peut compter en lisant le rapport         | La CLI : `sf update` le rafraîchit           |
| `security/dependencies.json`                        | La politique du projet : scanners épinglés, sévérité, dossiers, constats revus                   | Vous : écrit s'il est absent, jamais réécrit |
| `.github/workflows/dependency-security.yml`         | Le workflow et son job, tous deux nommés `Dependency security`                                   | La CLI : `sf update` le rafraîchit           |

- Un **projet généré** (`sf new`) reçoit les cinq fichiers : la racine du monorepo, et chaque dépôt d'un multirepo. `sf update` les apporte à un projet généré plus tôt par le rafraîchissement des
  templates, comme tout nouveau fichier de template.
- Un **projet harness seul** (`sf new --profile harness`, `sf update`) les reçoit quand il a un lockfile npm ou un `go.mod`. Un projet qui n'a ni l'un ni l'autre ne reçoit **aucun des cinq fichiers**,
  et `sf new` ou `sf update` dit pourquoi : le contrôle n'a rien à lire. Le module harness passe de la version 5 à la version 6 avec la migration `add-dependency-security` (voir
  [Mettre à jour les projets](/fr/guide/updating-projects)). Un projet qui porte déjà le contrôle d'avant son rapport reçoit le fichier de schéma au prochain `sf update`, comme tout fichier du harness
  que la CLI se met à suivre.
- **Le contrôle n'est ajouté qu'à l'installation, pour l'instant.** Un projet harness seul qui n'avait rien à contrôler quand le harness a été installé (typiquement `sf new --profile harness` avant le
  premier `npm install`) ne reçoit pas le contrôle quand un lockfile apparaît plus tard. `sf update` le lui dit (le projet a maintenant quelque chose à contrôler et ne porte aucun contrôle) et renvoie
  ici. Un projet qui **lance déjà un contrôle** à lui est un autre cas, avec une commande qui lui apporte celui du harness : voir [Un projet qui a déjà un contrôle](#un-projet-qui-a-deja-un-controle).
- Un fichier de ce nom que le harness n'a pas écrit, ou que vous avez modifié, reste tel quel : la version de la CLI va dans `<chemin>.saasfoundry.new` et vous la fusionnez. `sf update --dry-run`
  liste ce qui serait écrit.

## Un projet qui a déjà un contrôle

Un projet a **un seul** contrôle de dépendances. Deux contrôles sur un dépôt lèvent chaque avis deux fois, et une pull request passe au rouge pour la même dépendance sous deux noms de check. Avant
d'installer le sien, le harness cherche donc un contrôle que le projet a déjà :

- un **job de workflow** qui lance un scanner connu : `npm audit` (et `npm run audit`), `yarn audit`, `pnpm audit`, `audit-ci`, `better-npm-audit`, `govulncheck`, `snyk`, `osv-scanner`, `trivy`, le
  scan Anchore, l'action de revue des dépendances et OWASP dependency-check, dans n'importe quel fichier de `.github/workflows/` (chaque dépôt d'un multirepo est regardé séparément) ;
- un **`security.scan`** dans `.saasfoundry.json`, ou un **`ci.security`** dans `.molten/project.json`, qui nomme un check autre que celui du harness (`Dependency security / Dependency security`).

Le workflow du harness et sa propre déclaration ne comptent jamais comme un autre contrôle. La détection lit les fichiers et ne lance rien.

**Quand il en trouve un.** Le harness n'installe aucun contrôle à côté : ni dans `sf update` (la migration harness 5 vers 6 et le rafraîchissement des templates compris), ni dans
`sf new --profile harness`. Il dit lequel il a trouvé et quoi faire :

```text
This project already has a dependency scan (Audit / deps (.github/workflows/audit.yml, npm audit)): the harness did not add its own, so no advisory is raised twice. Ask the developer, then run
sf security scan keep (keep the project's scan) or sf security scan replace (use the harness's scan instead).
```

**Vous choisissez, une fois.** La réponse est enregistrée dans `.saasfoundry.json` sous `security.choice` (`{ "scan": "harness" | "project", "decidedAt": "<date>" }`) et n'est jamais redemandée. Un
`sf update` ou un `sf new --profile harness` interactif la pose en une seule question ; `sf security scan keep` et `sf security scan replace` l'enregistrent en ligne de commande.
`sf security scan clear` la reprend, et la prochaine mise à jour interactive redemande.

| Choix                               | Effet                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `keep` (`project`)                  | Le harness n'installe aucun contrôle. Le contrôle que le projet lance est déclaré là où les outils le lisent (`security.scan`, et `ci.security` par [la déclaration](#ou-le-controle-est-declare)). Si le contrôle du harness était déjà installé, la commande propose de le retirer, et ne le retire que si vous dites oui |
| `replace` (`harness`)               | Le contrôle du harness est installé dès qu'aucun autre workflow ne lance un contrôle, et déclaré. Les workflows du contrôle du projet ne sont retirés que si vous les nommez ou les confirmez                                                                                                                               |
| plus tard (la question interactive) | Rien n'est enregistré et rien n'est installé. La question revient au prochain `sf update` interactif                                                                                                                                                                                                                        |

**Ce que fait une exécution scriptée.** `sf update --non-interactive`, `--dry-run`, `--json` et `sf new --non-interactive` n'installent jamais un second contrôle, ne demandent jamais et ne retirent
jamais rien. Ils affichent l'avis ci-dessus. `sf update --dry-run --json` rapporte ce qu'il a trouvé sous `dependencyScan` (le choix enregistré, les contrôles trouvés, et si une vraie exécution
demanderait). `sf status` porte la même chose dans sa ligne `dependency-scan` et comme avertissement `dependencyScan` tant que vous n'avez pas décidé : un agent qui le lit vous le demande au lieu de
choisir.

**Remplacer ne retire que ce que vous avez confirmé, et seulement des fichiers entiers.**

- Un workflow est retirable quand **tous** ses jobs sont des jobs de contrôle : retirer le fichier retire le contrôle et rien d'autre. La commande les liste un par un et demande, avec non par défaut,
  ou retire ceux que vous nommez avec `--remove <chemin>`.
- Un job de contrôle dans un workflow qui fait autre chose (un workflow `CI` avec un job `build` et un job `audit`) est **nommé et jamais modifié** : la commande dit quel job lance encore un contrôle
  et vous demande de le retirer, puis de relancer `sf security scan replace`.
- Seuls les workflows entiers et, pour `keep`, les fichiers du contrôle propre du harness peuvent être retirés. Un fichier du harness que vous avez modifié depuis que la CLI l'a écrit n'est jamais
  retiré : la commande le dit et le laisse.
- Un fichier à un chemin dont le contrôle du harness a besoin, et que le harness n'a pas écrit, reste tel quel, et la version du contrôle va dans `<chemin>.saasfoundry.new`.
- Rien d'autre n'est touché : le manifeste et `.molten/project.json` ne changent que par leurs déclarations.

**Le choix tient à chaque `sf update` suivant.** Dans un dépôt où le harness n'installe aucun contrôle (le projet a gardé le sien, personne n'a encore décidé, ou `replace` attend qu'un workflow
disparaisse), le rafraîchissement des templates ne rajoute pas les fichiers du contrôle et ne réécrit pas ceux qui sont là. Là où le contrôle du harness est installé, le rafraîchissement le garde
comme tout autre fichier du harness. Un projet qui a décidé n'a plus d'avertissement dans `sf status`.

Les commandes sont dans [`sf security scan`](/fr/cli/sf-security#sf-security-scan).

## Le workflow

`Dependency security / Dependency security` s'exécute sur les pull requests vers la branche de travail, la branche de release et chaque ligne (`rc-*`, `milestone/**` et `stream/**`, d'après les motifs
de branches du manifeste), sur les pushs vers la branche de travail, chaque semaine, et à la demande. Il installe le npm que la politique épingle, installe Go seulement si le projet a un `go.mod`,
puis lance le script avec `--out`, de sorte que l'exécution laisse [un rapport](#le-rapport). Il ne fait que lire le dépôt (`contents: read`) et chaque action qu'il utilise est épinglée à un commit.
Les noms de branches viennent de `.saasfoundry.json`.

Après le contrôle, trois étapes s'exécutent quoi qu'il ait fait, une exécution en échec comprise : l'une écrit un rapport si le contrôle n'en a pas écrit, l'une affiche `report.md` dans le résumé du
job, l'une téléverse le rapport comme artefact.

L'exécution hebdomadaire compte : un avis publié dans la nuit peut bloquer un projet qui n'a pas changé.

## Où le contrôle est déclaré

Un outil qui lit la CI de votre projet ne devrait pas avoir à deviner quel check est le contrôle, ni où est son rapport. SaaSFoundryAI le déclare à deux endroits, dans la forme du `ci.security` de
MoltenTerm :

| Fichier                | Clé             | Écrit                                                                 |
| ---------------------- | --------------- | --------------------------------------------------------------------- |
| `.saasfoundry.json`    | `security.scan` | Toujours, dès que le contrôle du harness est installé                 |
| `.molten/project.json` | `ci.security`   | Seulement quand le dépôt a déjà ce fichier : la CLI ne le crée jamais |

```json
"security": {
  "scan": {
    "checks": ["Dependency security / Dependency security"],
    "report": { "artifact": "dependency-security-*", "file": "report.json", "format": "moltenterm" },
    "dependencyfiles": ["security/dependencies.json", "scripts/saasfoundry/dependency-*.cjs"]
  }
}
```

- `checks` nomme le check que produit le workflow installé, `<nom du workflow> / <nom du job>`, tel qu'une pull request le liste. Un check nommé ici doit tourner sur chaque pull request :
  `sf security unblock` attend un verdict de chacun.
- `report` dit où une exécution en échec laisse son rapport : l'artefact (un glob, car son nom porte le numéro d'exécution), le fichier qu'il contient et son format.
- `dependencyfiles` sont les fichiers, en plus des manifestes et lockfiles habituels, dont le changement compte comme un changement de dépendances : la politique, et le script et le module de règles
  qui la lisent.

Un outil qui lit l'un ou l'autre fichier suit le contrôle sans vous poser de question. La déclaration est construite à partir des noms de l'installeur lui-même : elle ne peut pas s'écarter du
workflow.

**Quand elle est écrite.** `sf new` (les deux profils), chaque `sf update` et `sf security declare` l'écrivent, et seulement là où le contrôle du harness lui-même est installé : son script, et le
workflow qui le lance sous les noms ci-dessus. Un projet qui a écrit son propre workflow `Dependency security` n'est pas déclaré comme celui du harness. L'étape est idempotente : une deuxième
exécution ne change rien. Dans un multirepo, chaque dépôt a son propre manifeste et son propre `.molten/project.json`, déclarés un par un.

**Elle n'écrase jamais en silence.** Un `security.scan` que le manifeste contient déjà n'est jamais remplacé par celui du harness. Quand `.molten/project.json` déclare déjà un `ci.security` qui dit
autre chose, les deux déclarations sont montrées et vous choisissez :

| Choix     | Effet                                                                                                 |
| --------- | ----------------------------------------------------------------------------------------------------- |
| `replace` | `.molten/project.json` prend la déclaration du projet. Seul `ci.security` est réécrit                 |
| `adopt`   | `.saasfoundry.json` enregistre la déclaration de `.molten/project.json` ; le fichier n'est pas touché |
| `leave`   | Les deux restent comme ils sont. `leave` est redemandé au prochain `sf update` interactif             |

Un `sf update` interactif pose la question. Un `sf update` non interactif, `sf update --dry-run` et `sf new` ne la posent jamais : ils n'écrivent rien et affichent les deux déclarations avec la
commande à lancer, `sf security declare --molten <replace|adopt|leave>`. Un `.molten/project.json` illisible, ou qui est un lien, n'est jamais écrit et la mise à jour le dit. L'édition change
`ci.security` et rien d'autre : le reste du fichier, sa mise en forme comprise, reste identique octet pour octet, et le résultat est relu avant d'être écrit.

**La lire.** `sf status` affiche une ligne `dependency-scan` avec le check déclaré, son rapport et si `.molten/project.json` dit la même chose ; `sf security status` donne le détail. Voir
[`sf security`](/fr/cli/sf-security).

## Ce qui bloque

| Constat                                                                                          | Résultat                                       |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| Élevé ou critique (`failOn`), dans une dépendance qui part avec le projet                        | **Bloque** : code de sortie 1                  |
| Modéré ou faible, dans une dépendance d'exécution                                                | Signalé, ne fait pas échouer                   |
| Dans une dépendance de développement seul (`devDependencies` et ce dont elles seules ont besoin) | Signalé, ne fait pas échouer                   |
| Dans une dépendance de documentation seule (un dossier listé dans `documentation`)               | Signalé, ne fait pas échouer                   |
| Une vulnérabilité Go que le code du projet importe ou requiert sans jamais l'appeler             | Signalée, ne fait pas échouer                  |
| Une vulnérabilité Go que le code du projet appelle (`govulncheck` ne donne pas de sévérité)      | **Bloque**                                     |
| Un constat que la politique enregistre comme revu, jusqu'à sa date d'expiration                  | Signalé comme revu, ne fait pas échouer        |
| Un constat revu dont la date d'expiration est passée                                             | **Bloque** de nouveau, le lendemain de la date |

Pour npm, « exécution » se lit dans le lockfile : un paquet atteint depuis les `dependencies`, les `optionalDependencies` ou les pairs obligatoires d'un workspace est d'exécution ; un paquet atteint
seulement par les `devDependencies` est de développement ; un paquet atteint seulement depuis un workspace situé sous un dossier `documentation` est de documentation. Ce que le lockfile ne sait pas
placer compte comme exécution : le contrôle ne cache jamais un constat qu'il n'a pas su classer.

Un constat qui bloque n'est pas toujours le fait de la pull request : un avis publié pendant la nuit fait passer le contrôle au rouge sur chaque pull request ouverte. `sf security classify` lit le
rapport du run en échec et le diff de la pull request, et dit quels avis bloquants la pull request apporte et lesquels sont un blocage partagé (voir
[`sf security classify`](/fr/cli/sf-security#sf-security-classify)). Un blocage partagé est déposé une fois ([`sf security ticket`](/fr/cli/sf-security#sf-security-ticket)) et corrigé dans une seule
pull request, et [`sf security unblock`](/fr/cli/sf-security#sf-security-unblock) dit quelles pull requests son merge débloque, puis vérifie chacune avec un run qui contient le correctif.

## Codes de sortie et statuts

| Code de sortie | Statut                  | Sens                                                                                                     |
| -------------- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| 0              | `reported-only`         | Chaque scanner a tourné et rien ne bloque                                                                |
| 1              | `blocked-policy`        | Chaque scanner a tourné et au moins un constat bloque                                                    |
| 2              | `scanner-input-failure` | Une partie du contrôle n'a pas pu tourner : **jamais 0**. Les constats de ce qui a tourné restent listés |

Les noms de statut sont ceux que rapporte le contrôle de MoltenTerm lui-même : un outil qui lit l'un lit l'autre. Les versions précédentes du contrôle nommaient les deux premiers `pass` et `blocked` ;
`sf update` apporte le script, et avec lui les noms, et un workflow qui lisait `status` doit lire `exitCode`, qui n'a jamais changé.

Un contrôle qui ne peut pas tourner sort avec 2, quoi qu'il ait trouvé ailleurs. Les raisons sont nommées : pas de fichier de politique, une politique invalide, pas de lockfile pour un `package.json`
qui déclare des dépendances (`missing-lockfile`), un lockfile antérieur à la version 2, un npm ou un `govulncheck` d'une autre version que celle épinglée (`scanner-version`), un registre ou une base
de vulnérabilités qui n'a pas répondu, un scanner qui a dépassé son délai. Un `npm audit` auquel le registre n'a pas répondu est retenté une fois avant de compter. Un projet sans lockfile npm ni
`go.mod` est `no-ecosystem`.

Le contrôle affiche un résumé. Avec `--json`, il affiche à la place le résultat entier : statut, code de sortie, couverture, constats, raisons. Il n'affiche jamais de chemin absolu, de valeur
d'environnement ni de jeton.

```bash
node scripts/saasfoundry/dependency-scan.cjs            # résumé
node scripts/saasfoundry/dependency-scan.cjs --json     # le résultat en JSON
node scripts/saasfoundry/dependency-scan.cjs --root ../autre-projet
node scripts/saasfoundry/dependency-scan.cjs --out security-report   # les fichiers du rapport, dans un dossier vide
```

## Le rapport

Avec `--out <dossier>`, le contrôle y écrit son rapport, **quel que soit le verdict** : un succès, un blocage et un contrôle qui n'a pas pu tourner laissent les mêmes fichiers.

| Fichier       | Pour         | Contient                                                                                                                                                     |
| ------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `report.json` | Un outil     | Le résultat : statut, code de sortie, couverture, constats, raisons, notes, et la liste des sorties brutes. Son format est celui que lit `moltenterm`        |
| `report.md`   | Une personne | Le même résultat en Markdown : le statut, ce qui a été contrôlé, les constats bloquants d'abord, puis les constats revus et ceux qui sont seulement signalés |
| `raw/*.json`  | Une personne | La sortie de chaque scanner natif (`npm audit`, `govulncheck`), expurgée, pour quand le résumé ne suffit pas                                                 |

Le dossier doit être absent ou vide : le contrôle refuse un dossier qui contient un fichier, avec le code 2 et avant de contrôler quoi que ce soit, de sorte qu'un rapport ne se mélange jamais aux
fichiers d'une autre exécution. Il écrit `report.json` en dernier, en un seul fichier, de sorte qu'un lecteur qui le trouve trouve un rapport complet. S'il ne peut pas écrire les fichiers, il sort
avec 2, jamais 0.

**Un constat** porte ce dont un lecteur a besoin pour agir : `id`, `package`, `version`, `fixedVersion`, `severity`, `title`, `surface` (`shipped-runtime`, `developer-build-install` ou `docs-only`),
`published` (le jour, pour un avis Go) et `verdict` (`blocked` ou `reported`). Il porte aussi ce que la politique en a fait : `disposition` (`blocking`, `reviewed` ou `reported`), `why`, la revue
quand il y en a une, et le `location` du lockfile ou du module d'où il vient. Un constat revu est `reported`, jamais `blocked`, jusqu'à l'expiration de sa revue.

**Le schéma** est `scripts/saasfoundry/dependency-report.schema.json` (JSON Schema draft-07). C'est le contrat du rapport : chaque champ qu'il contient, les trois statuts et le code de sortie qui va
avec chacun, et la règle qu'un chemin est relatif au projet. Le contrôle n'écrit aucun chemin absolu, aucune valeur d'environnement ni aucun jeton dans aucun des fichiers, et le schéma refuse un
chemin absolu, qui commence par `~` ou `file:`, ou qui sort du projet.

**Un contrôle qui n'a pas pu démarrer** laisse quand même un rapport. Si le script plante, ou ne peut pas charger son module de politique, il écrit un rapport `scanner-input-failure` minimal qui dit
pourquoi. S'il n'a pas tourné du tout (une étape avant lui a échoué, le job a dépassé son délai), c'est le workflow qui écrit ce rapport. L'artefact n'est jamais vide, et un rapport absent ne se lit
jamais comme un succès.

### En CI

Le workflow écrit le rapport dans le dossier temporaire du runner, hors de l'extraction du dépôt, de sorte que le contrôle ne lit jamais sa propre sortie, puis :

- affiche `report.md` dans le **résumé du job**, de sorte que le verdict est sur la page de l'exécution sans rien télécharger. Le Markdown est borné : un projet avec des milliers de constats liste les
  40 premiers de chaque groupe et dit combien d'autres `report.json` en contient ;
- téléverse le dossier comme artefact **`dependency-security-<numéro d'exécution>-<tentative>`**, avec `report.json` à sa racine, pendant **30 jours**. Une nouvelle tentative du job téléverse sous un
  nom qui lui est propre, et un lecteur qui veut les rapports d'un projet cherche `dependency-security-*`. Le téléversement fait échouer l'étape quand il n'y a rien à téléverser, au lieu d'avertir.

Les étapes du rapport s'exécutent aussi sur une exécution en échec : une exécution bloquée est justement celle dont on lit le rapport.

Téléchargez un artefact avec la CLI GitHub :

```bash
gh run download <id de l'exécution> --name dependency-security-<numéro d'exécution>-<tentative>
```

Un outil qui lit ces rapports n'a besoin de rien d'autre du projet : le nom de l'artefact, `report.json` à sa racine, et le nom du format, `moltenterm`.

## Le fichier de politique

`security/dependencies.json`, format version 1. Une clé que le contrôle ne connaît pas est une erreur : une faute de frappe ne fait jamais taire la politique.

```json
{
  "version": 1,
  "scanners": { "npm": "11.21.3", "govulncheck": "v1.10.0" },
  "failOn": "high",
  "documentation": [],
  "exclude": [],
  "reviewed": []
}
```

| Clé                    | Sens                                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scanners.npm`         | Le npm que le contrôle utilise. Une version complète (`11.21.3`) ou un préfixe (`11`, toute 11.x). Le workflow l'installe ; tout autre npm donne le code 2                                                                                                                                                                                         |
| `scanners.govulncheck` | La version exacte de `govulncheck`, installée avec `go install` avant le contrôle                                                                                                                                                                                                                                                                  |
| `failOn`               | La sévérité minimale qui bloque : `low`, `moderate`, `high` (défaut) ou `critical`. Un constat de sévérité inconnue compte comme l'atteignant                                                                                                                                                                                                      |
| `documentation`        | Les dossiers dont les dépendances ne servent qu'à la documentation. Un constat y est signalé, pas bloquant                                                                                                                                                                                                                                         |
| `exclude`              | Les dossiers où le contrôle ne cherche ni lockfile, ni `go.mod`, ni `package.json` : une fixture de test, un template. Il n'exclut pas un workspace npm qu'un lockfile liste : ce workspace est audité avec son lockfile, où qu'il soit. Un `package.json` avec des dépendances et sans lockfile, hors des dossiers exclus, est `missing-lockfile` |
| `reviewed`             | Les constats que vous acceptez pour l'instant, chacun avec `advisory` (un identifiant GHSA, CVE ou GO), `reason` et `expires` (une date, `AAAA-MM-JJ`)                                                                                                                                                                                             |

```json
"reviewed": [
  {
    "advisory": "GHSA-xxxx-xxxx-xxxx",
    "reason": "La fonction vulnérable n'est jamais appelée ; mise à jour suivie dans #123",
    "expires": "2027-01-31"
  }
]
```

Une revue accepte le constat jusqu'à sa date `expires`, et le constat bloque de nouveau le lendemain (UTC). Le contrôle signale une revue qui ne correspond à aucun constat et une revue qui expire dans
les deux semaines. Revoyez le constat, ne le faites pas taire : la raison est ce que le lecteur suivant verra.

### Monter de version d'abord, revoir sinon

Un constat bloquant se corrige en montant la dépendance à sa version corrigée ou au-delà. Pour une dépendance transitive, mettez à jour le parent qui la demande ou régénérez le lockfile, et n'utilisez
une entrée `overrides` qu'en dernier recours. Pour la bibliothèque standard de Go, changez la ligne `go` ou `toolchain` du `go.mod` racine ; un projet sans `go.mod` racine est contrôlé avec le dernier
Go stable (voir les limites connues), de sorte qu'aucune de ces lignes ne change le résultat : relancez le contrôle quand un Go stable contient le correctif, ou revoyez d'ici là. Quand une montée
fonctionne à certains endroits et pas à d'autres, montez partout où c'est possible et nommez dans la revue l'emplacement qui ne peut pas l'être.

Une revue sert à ce qui ne peut pas être monté : il n'existe pas de correctif, ou la montée casse le build. **Un rapport sans version corrigée ne prouve pas qu'il n'existe pas de correctif** : npm
peut en avoir un pour une plage qui ne nomme aucune version, typiquement pour un paquet transitif. Avant de revoir, lisez l'avis et le champ `fixAvailable` de `npm audit --json`. Un `false` n'y prouve
rien non plus, npm donnant une seule valeur par paquet et non par chemin, et le correctif qu'il propose peut être un changement majeur ou une version plus ancienne du parent. La `reason` d'une revue
dit pourquoi le constat ne s'applique pas ou ce qui casse, et son `expires` est au plus à **90 jours**. Dans la correction d'un blocage partagé, l'agent suit la même règle et indique pour chaque avis
laquelle des deux actions il a faite, en commentaire du ticket et dans la description de la pull request de correction.

Le contrôle ne refuse pas une revue qui enfreint cette règle : une politique qu'un projet a déjà continue donc de fonctionner. Il ajoute une note au rapport pour :

- une revue qui court à plus de 90 jours ;
- une revue qui accepte un constat bloquant ayant une version corrigée, ou pour lequel npm dit avoir un correctif. La note nomme les paquets, avec leur emplacement hors de la racine. Aucun contrôle ne
  peut dire si cette montée casse le build : lisez la raison.

Une revue sans `reason` ou sans date `expires` rend la politique invalide (code 2).

Le contrôle ignore `node_modules`, `vendor`, `testdata`, `dist`, `coverage`, les dossiers cachés et les liens symboliques.

## Réseau

Le contrôle télécharge ses scanners épinglés (le registre npm pour npm, le proxy de modules Go pour `govulncheck`) et envoie les coordonnées des paquets aux bases d'avis (le point d'accès d'audit du
registre npm, `vuln.go.dev`). Aucune autre donnée du projet ne quitte le runner.

## Limites connues

- **`npm audit` ne voit que le lockfile.** Une copie d'une bibliothèque embarquée dans un paquet lui est invisible : par exemple le DOMPurify qu'embarque l'éditeur Monaco n'est pas un paquet de
  l'arbre, donc un avis sur DOMPurify n'est pas signalé contre lui. Le contrôle ne peut pas trouver ce qu'aucun lockfile ne liste. Gardez ces copies en tête quand vous lisez un résultat vert, et
  suivez-les à la main (une entrée `reviewed` ne peut pas couvrir ce qui n'est jamais signalé).
- Lockfiles npm seulement : un projet qui utilise `yarn.lock` ou `pnpm-lock.yaml` n'a pas de lockfile npm, donc un projet harness seul de ce genre ne reçoit aucun des fichiers du contrôle, et un de
  ses `package.json` qui déclare des dépendances est `missing-lockfile` quand le contrôle tourne.
- Go : le contrôle analyse la plateforme hôte du runner ; le code compilé seulement pour une autre plateforme n'est pas analysé.
- Chaîne d'outils Go : `govulncheck` juge la bibliothèque standard par rapport au Go sur lequel il tourne. Le workflow installe le Go que demande le `go.mod` de la racine. Un projet à plusieurs
  modules, ou dont les modules sont seulement dans des sous-dossiers, est jugé avec une seule chaîne d'outils pour tous (celle de la racine, sinon la dernière stable) : la politique ne peut pas
  épingler une version de Go par module.
- Le workflow tourne sur `ubuntu-latest` ; le script n'est pas testé sous Windows.

## La voie de cycle de vie de ce dépôt

La voie Docker de cycle de vie lançait auparavant un `npm audit` qui lui était propre sur chaque projet généré. Elle lance maintenant le contrôle que le projet généré porte, de sorte que la voie et le
projet partagent une seule politique : un avis élevé en exécution dans un projet généré fait échouer la voie exactement comme il fait échouer la CI du projet. Ce dépôt lance aussi le même contrôle sur
lui-même, avec sa politique dans `security/dependencies.json`.

La voie lance le contrôle avec `--out` et lit ce qu'il laisse, comme la CI du projet : elle vérifie `report.json` contre le schéma que le projet porte, attend `report.md` et chaque sortie brute que le
rapport liste, et décide sur le `exitCode` du rapport, jamais sur un nom de statut. Un rapport qui ne valide pas est une erreur de la voie : un contrôle qui change de format ne passe donc pas
inaperçu.
