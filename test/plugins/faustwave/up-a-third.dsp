// SPDX-License-Identifier: MIT
// A note effect for the tests: key 60 in, key 64 out — at the velocity it came with; its off, the off.
declare name "Up a Third";
declare author "faustwave";
declare version "1.0.0";
declare license "MIT";
heard = button("in[midi:key 60]");
process = attach(0, heard : hbargraph("out[midi:keyon 64]", 0, 1));
