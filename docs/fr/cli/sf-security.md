# sf security

Déclarez le contrôle de sécurité des dépendances du projet là où les outils le lisent.

Le harness installe un contrôle dans chaque projet qu'il gère (voir [Sécurité des dépendances](/fr/guide/dependency-security)). `sf security` enregistre quel check est ce contrôle et où est son
rapport, dans `.saasfoundry.json` (`security.scan`) et, quand le dépôt en a un, dans `.molten/project.json` (`ci.security`, la déclaration que lit MoltenTerm). Un outil qui lit l'un ou l'autre suit le
contrôle sans vous poser de question.

`sf new` et chaque `sf update` le font déjà. `sf security declare` est la commande qui résout ce qu'ils n'ont fait que signaler.

## Utilisation

```bash
sf security declare [--molten <replace|adopt|leave>] [--non-interactive] [--dry-run] [--json]
sf security status [--json]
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

## Voir aussi

- [Sécurité des dépendances](/fr/guide/dependency-security) — ce que le contrôle vérifie, et où il est déclaré
- [`sf status`](/fr/cli/sf-status) — affiche la ligne `dependency-scan`
- [`sf update`](/fr/cli/sf-update) — déclare le contrôle à chaque mise à jour
