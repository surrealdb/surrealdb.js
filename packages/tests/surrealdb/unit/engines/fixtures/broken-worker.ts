/** A worker script that fails as it loads, as one a bundler moved or broke would. */
throw new Error("this worker script cannot start");
