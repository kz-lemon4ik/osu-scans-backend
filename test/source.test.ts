import { describe, expect, it } from "vitest";
import { networkOf } from "../src/maps";

describe("client network", () => {
  it("keeps an IPv4 address whole", () => {
    expect(networkOf("203.0.113.7")).toBe("203.0.113.7");
  });

  it("groups IPv6 addresses by their /64 network", () => {
    expect(networkOf("2001:db8:1:2:aaaa::1")).toBe(networkOf("2001:db8:1:2:ffff:1:2:3"));
    expect(networkOf("2001:db8:1:2::1")).not.toBe(networkOf("2001:db8:1:3::1"));
    expect(networkOf("2001:DB8:1:2::9")).toBe("2001:db8:1:2");
    expect(networkOf("::1")).toBe("0:0:0:0");
  });

  it("treats an IPv4-mapped IPv6 address as IPv4", () => {
    expect(networkOf("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });
});
