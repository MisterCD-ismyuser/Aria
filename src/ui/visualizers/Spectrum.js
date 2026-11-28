// Spectrum.js - Frequency bin processing with exponential transforms
// Ported from Vissonance (MIT) - pure math, no jQuery dependency

const SPECTRUM_BAR_COUNT = 64;
const SPECTRUM_DIMENSION_SCALAR = 4.5;
const SPECTRUM_MAX_EXPONENT = 5;
const SPECTRUM_MIN_EXPONENT = 3;
const SPECTRUM_EXPONENT_SCALE = 2;
const SPECTRUM_HEIGHT = 255;

function exponentialTransform(array) {
    const newArr = [];
    for (let i = 0; i < array.length; i++) {
        const exp = SPECTRUM_MAX_EXPONENT + (SPECTRUM_MIN_EXPONENT - SPECTRUM_MAX_EXPONENT) * (i / array.length);
        newArr[i] = Math.max(Math.pow(array[i] / SPECTRUM_HEIGHT, exp) * SPECTRUM_HEIGHT, 1);
    }
    return newArr;
}

function spectrumEase(v) {
    return Math.pow(v, 2.55);
}

export function getVisualBins(dataArray, numElements, spectrumStart, spectrumEnd) {
    const samplePoints = [];
    const newArray = [];
    let lastSpot = 0;

    for (let i = 0; i < numElements; i++) {
        let bin = Math.round(spectrumEase(i / numElements) * (spectrumEnd - spectrumStart) + spectrumStart);
        if (bin <= lastSpot) {
            bin = lastSpot + 1;
        }
        lastSpot = bin;
        samplePoints[i] = bin;
    }

    const maxSamplePoints = [];
    for (let i = 0; i < numElements; i++) {
        const curSpot = samplePoints[i];
        let nextSpot = samplePoints[i + 1];
        if (nextSpot == null) {
            nextSpot = spectrumEnd;
        }

        let curMax = dataArray[curSpot];
        let maxSpot = curSpot;
        const dif = nextSpot - curSpot;
        for (let j = 1; j < dif; j++) {
            const newSpot = curSpot + j;
            if (dataArray[newSpot] > curMax) {
                curMax = dataArray[newSpot];
                maxSpot = newSpot;
            }
        }
        maxSamplePoints[i] = maxSpot;
    }

    for (let i = 0; i < numElements; i++) {
        const curSpot = samplePoints[i];
        const nextMaxSpot = maxSamplePoints[i];
        let lastMaxSpot = maxSamplePoints[i - 1];
        if (lastMaxSpot == null) {
            lastMaxSpot = spectrumStart;
        }
        const lastMax = dataArray[lastMaxSpot];
        const nextMax = dataArray[nextMaxSpot];

        newArray[i] = (lastMax + nextMax) / 2;
        if (isNaN(newArray[i])) {
            newArray[i] = 0;
        }
    }

    return exponentialTransform(newArray);
}

export function getLoudness(arr) {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) {
        sum += arr[i];
    }
    return sum / arr.length;
}

export function modn(n, m) {
    return ((n % m) + m) % m;
}

export function arrayAverage(arr) {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) {
        sum += arr[i];
    }
    return sum / arr.length;
}
