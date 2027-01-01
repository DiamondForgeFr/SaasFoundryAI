# sf worktree

Préparez un worktree Git pour un ticket.

Chaque ticket est construit dans un worktree à lui, et un nouveau worktree ne contient que les fichiers suivis : pas de `node_modules`, donc les hooks de commit échouent ou ne s'exécutent pas.
Installer les dépendances dans chacun, c'était extraire des dizaines de milliers de fichiers par worktree, au moment où plusieurs agents démarrent ensemble. `sf worktree deps` remplit les dépendances
d'un worktree sans cette extraction quand il le peut.

## Utilisation

```bash
sf worktree deps [chemin] [--force] [--no-clone]
```

Exécutez la commande depuis le worktree, ou donnez un dossier qui en fait partie. C'est la même commande pour tous les agents de code : elle lance `git`, `cp` et `npm` avec leurs arguments en liste,
sans shell.

## `sf worktree deps`

| Option       | Description                                                                                                | Valeur par défaut |
| ------------ | ---------------------------------------------------------------------------------------------------------- | ----------------- |
| `[chemin]`   | Un dossier du worktree. La racine de son arbre de travail est utilisée                                     | `.`               |
| `--force`    | Supprime d'abord le `node_modules` propre au worktree quand il en a déjà un. Sans elle, la commande refuse | -                 |
| `--no-clone` | Ne clone jamais : lance toujours `npm ci --prefer-offline`                                                 | -                 |

### Deux façons de remplir les dépendances

| Chemin   | Ce qui s'exécute                                                  | Quand                                                      |
| -------- | ----------------------------------------------------------------- | ---------------------------------------------------------- |
| `clone`  | Un clone copy-on-write du `node_modules` du checkout principal    | Toutes les conditions du tableau suivant sont réunies      |
| `npm-ci` | `npm ci --prefer-offline`, le cache npm partagé évitant le réseau | L'une d'elles ne l'est pas : la ligne `path:` dit laquelle |

Un clone partage des blocs de disque avec sa source tant que l'un des deux n'est pas écrit, et ne partage rien d'autre : le `node_modules` du worktree est un dossier à lui, et une écriture d'un côté
est invisible de l'autre. La commande ne crée jamais de lien symbolique ni de lien physique vers le `node_modules` du checkout principal, parce qu'un lien laisserait l'installation d'un worktree
modifier celle de tous les autres.

Le clone n'est pris que si toutes ces conditions sont réunies. La première qui ne l'est pas est la raison affichée à côté de `npm ci` :

| Condition                                                                                                                                                    | Raison en cas d'échec   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| `--no-clone` n'a pas été donnée                                                                                                                              | `clone-disabled`        |
| La première entrée de `git worktree list` (le checkout principal) est un arbre de travail présent sur le disque                                              | `no-primary-checkout`   |
| Le `package-lock.json` du worktree est un objet JSON                                                                                                         | `lockfile-unreadable`   |
| Le `package-lock.json` du worktree est identique, octet pour octet, à celui du checkout principal                                                            | `lockfile-differs`      |
| Le checkout principal a un dossier `node_modules` (pas un lien)                                                                                              | `primary-not-installed` |
| L'installation du checkout principal est celle du lockfile : `node_modules/.package-lock.json`, écrit par npm, liste les mêmes versions et les mêmes sources | `primary-install-stale` |
| Le système de fichiers sait cloner : APFS sur un seul volume sous macOS ; un système de fichiers à reflinks (Btrfs, XFS, ZFS) sous Linux. Windows n'en a pas | `clone-unsupported`     |
| Aucun lien symbolique de l'arbre n'est absolu vers le checkout principal, et aucun n'est relatif et ne sort du worktree une fois copié                       | `unsafe-symlink`        |
| Chaque `cp` réussit                                                                                                                                          | `clone-failed`          |
| Chaque raccourci de `node_modules/.bin` se résout, et aucun fichier du clone n'est le fichier même du checkout principal                                     | `clone-check-failed`    |

Un clone se fait une entrée à la fois (un `clonefile` ou un reflink par fichier), et un `node_modules` compte une vingtaine de milliers d'entrées : un seul `cp` du dossier entier est limité par un
seul cœur. La commande crée elle-même le dossier, avec le mode de la source, et répartit ses entrées entre plusieurs programmes `cp` qui travaillent en même temps, quelques entrées chacun : autant que
la machine a de cœurs, huit au plus. Le premier `cp` qui échoue empêche les autres de démarrer, et la commande attend ceux qui tournent avant de supprimer quoi que ce soit.

La vérification de l'installation compte : un checkout principal mis à jour mais jamais réinstallé transmettrait sinon son arbre périmé à chaque worktree. La vérification du système de fichiers n'est
pas le code de sortie de `cp` : sous macOS, `cp -c` copie les octets quand le clone est refusé, donc la commande interroge d'abord le système de fichiers (un fichier d'essai sous Linux, le type du
volume sous macOS).

Un projet à workspaces (`workspaces` de npm) a aussi des dossiers `node_modules` propres sous ses paquets, pour ce qui n'a pas pu être remonté à la racine. Le lockfile les nomme, et chacun que le
checkout principal possède est cloné avec celui de la racine.

Un échec après le premier octet écrit supprime le clone (seulement celui du worktree) et se rabat sur `npm ci`.

### Après un clone

`npm ci` exécute les scripts `install`, `postinstall` et `prepare` du paquet racine une fois installé. Un clone exécute ceux que le projet déclare, dans cet ordre, pour que ce qu'ils mettent en place
existe dans le worktree : pour un projet avec husky 9, `prepare` est ce qui installe les hooks. Un script qui échoue arrête la commande avec le code 1 ; le clone reste en place.

### Ce qu'elle ne fait jamais

- Elle ne s'exécute jamais dans le checkout principal : elle refuse, et n'y écrit rien.
- Elle ne supprime jamais rien hors du worktree. `--force` supprime les dossiers `node_modules` propres au worktree ; un `node_modules` qui est un lien est délié, jamais suivi.
- Elle ne gère que npm (`package-lock.json`). Un projet avec un autre lockfile en est informé, et le lockfile est nommé (Yarn, pnpm, Bun) : installez ses dépendances avec son propre gestionnaire de
  paquets.

## Ce qu'elle affiche

```text
Dependencies of /chemin/du/worktree
  path:        clone, copy-on-write from the primary checkout (nothing is linked: the worktree has its own node_modules)
  directories: node_modules
  entries:     20,539 (18,326 files, 41 links, 2,172 directories)
  then ran:    npm run prepare
  elapsed:     7.0 s
```

Sur le chemin `npm ci`, la ligne `path:` porte la raison, par exemple `npm ci --prefer-offline (the lockfile differs from the primary checkout's)`. `elapsed` est le temps écoulé entre la première
vérification et la dernière écriture ; compter les entrées n'en fait pas partie. Les lignes sont toujours en anglais.

## Codes de sortie

| Code | Signification                                                                                                                                                                     |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Les dépendances sont en place, quel que soit le chemin qui les a remplies                                                                                                         |
| `1`  | Refus (le checkout principal, pas un arbre de travail, un projet qui n'est pas npm, un `node_modules` déjà là sans `--force`), `npm ci` a échoué, ou un script du projet a échoué |

## Exemples

```bash
# Dans un nouveau worktree : cloner quand c'est possible, installer sinon
sf worktree deps
```

```bash
# De n'importe où, pour un worktree donné par son chemin
sf worktree deps ../mon-projet-ticket-42
```

```bash
# Un worktree qui a déjà un node_modules, rempli à nouveau
sf worktree deps --force
```

```bash
# Ne pas cloner, par exemple quand une dépendance écrit le chemin du checkout dans node_modules
sf worktree deps --no-clone --force
```
