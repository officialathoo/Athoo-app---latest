import test from "node:test";
import assert from "node:assert/strict";
import { bookingJobSite, jobCoordinatePair, boundedArrivalSetting, bookingArrivalPolicy } from "../src/domain/jobSite.ts";
import { getBookingJobSite } from "../../athoo-app/services/jobSite.ts";
import { parseCoordinateSearch, exactCoordinateSuggestion } from "../../athoo-app/services/coordinateSearch.ts";

test("search accepts decimal coordinate paste without confusing houses, streets and local POIs", () => {
  for (const value of ["33.6844, 73.0479", "33.6844 73.0479", " (33.6844, 73.0479) "]) {
    assert.deepEqual(parseCoordinateSearch(value), { kind: "coordinate", latitude: 33.6844, longitude: 73.0479 });
  }
  for (const value of ["House 12, Street 3, G-8 Islamabad", "PKLI & RC Rawalpindi", "Local shop, Dhok Hassu", "Street 3", "10 Downing Street"]) {
    assert.equal(parseCoordinateSearch(value).kind, "text", value);
  }
  for (const value of ["91, 73", "33, 181", "33.7,", "33, 73, 20", "-91 -73", "0, -181"]) {
    assert.equal(parseCoordinateSearch(value).kind, "invalid", value);
  }
  assert.deepEqual(parseCoordinateSearch("-90, 180"), {kind:"coordinate",latitude:-90,longitude:180});
});

test("exact coordinate candidate cannot be moved by reverse lookup, even if address is unavailable", () => {
  for (let i=0; i<1000; i++) {
    const latitude = 33 + i/1e6, longitude = 73 + i/1e6;
    const coordinate = parseCoordinateSearch(`${latitude}, ${longitude}`);
    assert.equal(coordinate.kind, "coordinate");
    if (coordinate.kind !== "coordinate") throw Error("expected coordinate");
    const absent = exactCoordinateSuggestion(coordinate);
    const labelled = exactCoordinateSuggestion(coordinate, {label:"22-A Fixture Lane",city:"Fixture City",area:"Fixture District",countryCode:"PK",lat:0,lng:0} as any);
    assert.equal(absent.lat, latitude); assert.equal(absent.lng, longitude);
    assert.equal(labelled.lat, latitude); assert.equal(labelled.lng, longitude);
    assert.equal(absent.city, undefined);
    assert.equal(labelled.label, "22-A Fixture Lane");
    assert.equal(labelled.secondary, `${latitude}, ${longitude}`);
  }
});

test("server and navigation agree on saved site over customer-device coordinates; invalid pairs never mix", () => {
  const booked = {pickedLat:33.7,pickedLng:73.05,customerLat:31.5,customerLng:74.3};
  assert.deepEqual(bookingJobSite(booked),{lat:33.7,lng:73.05});
  assert.deepEqual(getBookingJobSite(booked),{latitude:33.7,longitude:73.05});
  const legacy = {pickedLat:null,pickedLng:73.05,customerLat:31.5,customerLng:74.3};
  assert.deepEqual(bookingJobSite(legacy), {lat:31.5,lng:74.3});
  assert.deepEqual(getBookingJobSite(legacy), {latitude:31.5,longitude:74.3});
  const incomplete={pickedLat:33.7,pickedLng:null,customerLat:null,customerLng:73.05};
  assert.equal(bookingJobSite(incomplete),null);assert.equal(getBookingJobSite(incomplete),null);
  for(const [lat,lng] of [[null,0],["",73],[true,73],[91,73],[33,181],[NaN,73],[{},73]]) assert.equal(jobCoordinatePair(lat,lng),null);
  assert.equal(boundedArrivalSetting("bad",1,.1,5),1);
  assert.equal(boundedArrivalSetting("99",1,.1,5),5);
  assert.equal(boundedArrivalSetting("",1,.1,5),1);
});

test("arrival policy defaults to 100m and caps legacy 1km/250m configuration", () => {
  assert.deepEqual(bookingArrivalPolicy(), { radiusMeters: 100, maxAccuracyMeters: 50 });
  assert.deepEqual(bookingArrivalPolicy("1", "250"), { radiusMeters: 100, maxAccuracyMeters: 50 });
  assert.deepEqual(bookingArrivalPolicy("0.075", "35"), { radiusMeters: 75, maxAccuracyMeters: 35 });
  assert.deepEqual(bookingArrivalPolicy("invalid", ""), { radiusMeters: 100, maxAccuracyMeters: 50 });
});
