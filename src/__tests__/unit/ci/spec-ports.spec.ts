import { resolve } from 'path'

import { fixedPorts, specPortOffences } from '../../../../scripts/check-spec-ports'

// #1655 — a spec that listens on a port written in its source fails on the machine where something else holds it (#963, #1654)
describe('no spec listens on a fixed port', () => {
  it('holds for every spec and helper of this repository', () => {
    expect(specPortOffences(resolve(__dirname, '../../../..'))).toEqual([])
  })

  it.each([
    ['a number', "server.listen(45998, '127.0.0.1')", 1],
    ['a number as a text', "server.listen('45998')", 1],
    ['the port of the options', "server.listen({ host: '127.0.0.1', port: 45998 })", 1],
    ['a constant', 'const PORT = 45998\nserver.listen(PORT)', 2],
    ['a constant under the name of the option', 'const port = 45998\nserver.listen({ port })', 2],
    ['a cast', 'createServer().listen(45998 as number)', 1],
    ['a function that listens on its parameter', "function hold(port: number, host = '::') {\n  server.listen(port, host)\n}\nhold(45998)", 4],
    [
      'a function that calls such a function',
      'const hold = (host: string, port: number) => new Promise((done) => server.listen(port, host, done))\nconst both = (port: number) => hold(HOST, port)\nboth(45998)',
      3
    ],
    ['code given to a child process', "spawn('node', ['-e', `require('http').createServer().listen(45998, '127.0.0.1')`])", 1],
    ['code with a value in it', 'const code = `${before}.listen({ port: 45998 }, () => ${after})`', 1]
  ])('refuses %s', (_name, source, line) => {
    expect(fixedPorts(source)).toEqual([{ line, port: 45998 }])
  })

  it.each([
    ['the port the system gives', "server.listen(0, '127.0.0.1')\nserver.listen({ port: 0 })"],
    ['a port that was found free', 'const port = await freePort()\nserver.listen(port)'],
    ['a function that is given one', 'const hold = (port: number) => server.listen(port)\nhold(base + 10)\nhold(0)'],
    ['a socket file', "server.listen('/tmp/agent.sock')"],
    ['a port that is named and not opened', "expect(url).toBe('http://localhost:5173')\nconst ports = { port: 5173 }\nresolvePorts({ web: 5173 })"],
    ['code whose port is a value', "const code = `createServer().listen(${port}, '127.0.0.1')`"]
  ])('accepts %s', (_name, source) => {
    expect(fixedPorts(source)).toEqual([])
  })
})
