# Sécurité des dépendances

SaaSFoundryAI installe un contrôle de sécurité des dépendances dans chaque projet qu'il gère. La CI du projet dit au développeur quand une dépendance a un avis de sécurité bloquant, et lequel, au lieu
d'une pull request qui passe au rouge pour une raison que personne ne peut lire.

Le contrôle trouve les écosystèmes du projet (chaque lockfile npm avec ses workspaces, chaque module Go), lance le scanner natif de chacun à une version que la politique épingle (`npm audit`,
`govulncheck`), et applique une politique qui dit ce qui bloque.

## Ce que `sf new` et `sf update` installent

| Fichier                                     | Rôle                                                                                             | À qui il appartient                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| `scripts/saasfoundry/dependency-scan.cjs`   | Le contrôle                                                                                      | La CLI : `sf update` le rafraîchit           |
| `scripts/saasfoundry/dependency-policy.cjs` | Les règles que le contrôle applique et la façon dont la sortie d'un scanner devient des constats | La CLI : `sf update` le rafraîchit           |
| `security/dependencies.json`                | La politique du projet : scanners épinglés, sévérité, dossiers, constats revus                   | Vous : écrit s'il est absent, jamais réécrit |
| `.github/workflows/dependency-security.yml` | Le workflow et son job, tous deux nommés `Dependency security`                                   | La CLI : `sf update` le rafraîchit           |

- Un **projet généré** (`sf new`) reçoit les quatre fichiers : la racine du monorepo, et chaque dépôt d'un multirepo. `sf update` les apporte à un projet généré plus tôt par le rafraîchissement des
  templates, comme tout nouveau fichier de template.
- Un **projet harness seul** (`sf new --profile harness`, `sf update`) les reçoit quand il a un lockfile npm ou un `go.mod`. Un projet qui n'a ni l'un ni l'autre ne reçoit **aucun des quatre
  fichiers**, et `sf new` ou `sf update` dit pourquoi : le contrôle n'a rien à lire. Le module harness passe de la version 5 à la version 6 avec la migration `add-dependency-security` (voir
  [Mettre à jour les projets](/fr/guide/updating-projects)).
- **Le contrôle n'est ajouté qu'à l'installation, pour l'instant.** Un projet harness seul qui n'avait rien à contrôler quand le harness a été installé (typiquement `sf new --profile harness` avant le
  premier `npm install`) ne reçoit pas le contrôle quand un lockfile apparaît plus tard. `sf update` le lui dit (le projet a maintenant quelque chose à contrôler et ne porte aucun contrôle) et renvoie
  ici ; une version ultérieure ajoutera le contrôle aux projets existants.
- Un fichier de ce nom que le harness n'a pas écrit, ou que vous avez modifié, reste tel quel : la version de la CLI va dans `<chemin>.saasfoundry.new` et vous la fusionnez. `sf update --dry-run`
  liste ce qui serait écrit.

## Le workflow

`Dependency security / Dependency security` s'exécute sur les pull requests vers la branche de travail et la branche de release, sur les pushs vers la branche de travail, chaque semaine, et à la
demande. Il installe le npm que la politique épingle, installe Go seulement si le projet a un `go.mod`, puis lance le script. Il ne fait que lire le dépôt (`contents: read`) et chaque action qu'il
utilise est épinglée à un commit. Les noms de branches viennent de `.saasfoundry.json`.

L'exécution hebdomadaire compte : un avis publié dans la nuit peut bloquer un projet qui n'a pas changé.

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

## Codes de sortie et statuts

| Code de sortie | Statut                  | Sens                                                                                                     |
| -------------- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| 0              | `pass`                  | Chaque scanner a tourné et rien ne bloque                                                                |
| 1              | `blocked`               | Chaque scanner a tourné et au moins un constat bloque                                                    |
| 2              | `scanner-input-failure` | Une partie du contrôle n'a pas pu tourner : **jamais 0**. Les constats de ce qui a tourné restent listés |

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
```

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
