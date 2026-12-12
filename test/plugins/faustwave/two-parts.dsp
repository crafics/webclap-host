// SPDX-License-Identifier: MIT
// A note effect for the tests, of two parts on two channels — a note output port each: key 60 in, key 64 out on
// channel 1 (its first port); key 62 in, key 67 out on channel 2 (its second) — at the velocity it came with.
declare name "Two Parts";
declare author "faustwave";
declare version "1.0.0";
declare license "MIT";
one = button("one in[midi:key 60]") : hbargraph("one out[midi:keyon 64 1]", 0, 1);
two = button("two in[midi:key 62]") : hbargraph("two out[midi:keyon 67 2]", 0, 1);
process = attach(0, one + two);
