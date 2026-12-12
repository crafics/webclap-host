// SPDX-License-Identifier: MIT
// A note effect for the tests that sends a controller beside its note: key 60 in, key 64 out on channel 1, and
// control change 74 on channel 2 (its second port) the velocity it came with, laid onto 0..127.
declare name "Sends CC";
declare author "faustwave";
declare version "1.0.0";
declare license "MIT";
one = button("one in[midi:key 60]") : hbargraph("one out[midi:keyon 64 1]", 0, 1);
cc = hslider("cc in[midi:ctrl 1]", 0, 0, 1, 0.001) : hbargraph("cc out[midi:ctrl 74 2]", 0, 1);
process = attach(0, one + cc);
