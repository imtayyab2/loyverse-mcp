#!/usr/bin/env node
import { loadDotEnv } from "../config.js";

// Load the local environment before anything reads process.env.
loadDotEnv(".env.remote");
loadDotEnv();

const { start } = await import("./serve.js");
void start;
