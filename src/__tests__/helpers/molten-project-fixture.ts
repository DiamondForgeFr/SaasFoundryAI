/**
 * A `.molten/project.json` as a project that follows the CLI's own layout writes it (#1386): four-space indent, a job on one line, a job
 * spread over several, long descriptions, and blocks after `ci`. It declares no `ci.security`. The tests that edit the file in place use it
 * to check that every line they did not mean to touch is still there, as it was.
 *
 * It is a fixture and not this repository's own file, because that one declares the scan since the repository dogfoods the command.
 */
export const MOLTEN_PROJECT_WITHOUT_SECURITY = `{
    "schema": 1,
    "name": "Demo",
    "icon": "docs/public/icon.svg",
    "versions": {
        "tagprefix": "v",
        "files": [
            { "path": "package.json", "format": "json", "keys": [["version"]] },
            { "path": "README.md", "format": "text", "pattern": "\\\\*\\\\*v{version}\\\\*\\\\*" }
        ],
        "changelogs": ["docs/changelog.md"],
        "format": "npm run format --"
    },
    "ci": {
        "prepare": { "run": "npm ci" },
        "statuses": "github",
        "jobs": [
            { "name": "format", "title": "Format check", "lane": "guards", "run": "npm run format:check" },
            { "name": "lint", "title": "Lint", "lane": "static", "run": "npm run lint" },
            { "name": "build", "title": "Build", "lane": "dist", "run": "npm run build", "description": "Cleans and recompiles dist/; every job that reads or rewrites dist/ shares this lane so none races it." },
            {
                "name": "jq-compat",
                "title": "jq specs under the runner's jq",
                "lane": "unit",
                "run": "npm run test:jq-compat",
                "description": "Runs the specs that drive the bash CLIs again under the jq release the CI runner ships."
            },
            { "name": "unit", "title": "Unit tests", "lane": "unit", "run": "npm run test:unit" }
        ]
    },
    "release": {
        "rc": [
            { "id": "prepare", "title": "Bump the version", "phase": "prepare", "run": "molten release prepare {tag} --pr" },
            {
                "id": "changelog-en",
                "title": "Write the {version} section of docs/changelog.md",
                "phase": "cut",
                "check": { "path": "docs/changelog.md", "contains": "## [{version}]" }
            }
        ]
    }
}
`
