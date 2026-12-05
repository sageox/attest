// Prints the environment variable named in argv[2], then waits for input.
process.stdout.write(`${process.argv[2]}=${process.env[process.argv[2]] ?? ""}\r\n`);
process.stdin.resume();
