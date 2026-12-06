#!/usr/bin/env node
import {main} from './surfaces/cli.js';
main().catch(err=>{console.error(err instanceof Error?err.stack??err.message:String(err));process.exitCode=1;});
