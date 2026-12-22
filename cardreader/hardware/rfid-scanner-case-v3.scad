part = "all"; // ["all", "white", "black"]

// --- Position toggles ---
flipMountingHoles = true; // Move mounting posts to the opposite diagonal
flipUSBPosition = true;   // Move USB-C to the other half of the same wall

tolerance = 0.2;
rfidPCBWidth = 40.6;
rfidPCBDepth = 43.2;
rfidPCBHoleInset = 7.7;
rfidPCBHoleRadius = 1.55;

pcbSecuringThreadWidth = 2.3;
pcbSecuringThreadStandoff = pcbSecuringThreadWidth * 2;
pcbStandoffHeight = 6;

usbCInsetFromBottom = 9.3;
usbCInsetFromSide = 16.6;
usbCWidth = 10.9;
usbCHeight = 5.8;
usbCTolerance = 0.2;

caseThickness = 2.5;
basePlateThickness = caseThickness;
wallWidth = caseThickness;
lidThickness = caseThickness;

caseWidth = rfidPCBWidth + (wallWidth * 2);
caseDepth = rfidPCBDepth + (wallWidth * 2);
caseHeight = 11.3 + pcbStandoffHeight;

heightOfTopOfRFIDPCB = 6;
thicknessOfRFIDPCB = 1.7;
basePlateToPCBSpacing = heightOfTopOfRFIDPCB - thicknessOfRFIDPCB;
snapHeight = 1;
snapGap = rfidPCBHoleRadius * 0.5;
snapWidth = rfidPCBHoleRadius + ((snapGap / 2) * 0.9);
pcbBraceWidth = rfidPCBWidth / 3;
pcbBraceDepth = rfidPCBDepth / 3;
cylinderFaces = 25;

// --- Deboss parameters ---
debossDepth = 0.4;
debossMargin = 0.15;
debossFont = "Liberation Sans:style=Bold";

// --- Rounded corners ---
cornerRadius = 3;

// --- Lid snap ridge parameters ---
snapBumpRadius = 0.9;
snapBumpProtrusion = 0.7;
snapRidgeLength = rfidPCBWidth * 0.4;
snapGrooveDepth = 0.5;
snapGrooveClearance = 0.7;
lipTolerance = tolerance;
// Effective interference per side:
// snapBumpProtrusion - lipTolerance = 0.5mm


module rfidPCBSupport() {
    module pcbSupportCylinder() {
        cylinder(
            h = basePlateToPCBSpacing,
            r = rfidPCBHoleRadius,
            $fn = cylinderFaces
        );
    }

    module snapCircle() {
        difference() {
            union() {
                cylinder(
                    h = heightOfTopOfRFIDPCB,
                    r = rfidPCBHoleRadius,
                    $fn = cylinderFaces
                );

                translate([0, 0, heightOfTopOfRFIDPCB])
                    cylinder(
                        snapHeight,
                        snapWidth,
                        0,
                        $fn = cylinderFaces
                    );
            }

            translate([
                -(snapGap / 2),
                -(rfidPCBHoleRadius * 1.3),
                0
            ])
                cube([
                    snapGap,
                    (rfidPCBHoleRadius * 1.3) * 2,
                    heightOfTopOfRFIDPCB + snapHeight
                ]);
        }
    }

    // Snap Pillar 1
    translate([
        (rfidPCBWidth / 2) - rfidPCBHoleInset,
        -((rfidPCBDepth / 2) - rfidPCBHoleInset),
        0
    ])
        snapCircle();

    // Snap Pillar 2
    translate([
        -((rfidPCBWidth / 2) - rfidPCBHoleInset),
        (rfidPCBDepth / 2) - rfidPCBHoleInset,
        0
    ])
        snapCircle();

    // Support Pillar 1
    translate([
        (rfidPCBWidth / 2) - rfidPCBHoleInset,
        (rfidPCBDepth / 2) - rfidPCBHoleInset,
        0
    ])
        pcbSupportCylinder();

    // Support Pillar 2
    translate([
        -((rfidPCBWidth / 2) - rfidPCBHoleInset),
        -((rfidPCBDepth / 2) - rfidPCBHoleInset),
        0
    ])
        pcbSupportCylinder();

    // Optional PCB brace:
    // translate([-pcbBraceWidth/2, -pcbBraceDepth/2, 0])
    //     cube([pcbBraceWidth, pcbBraceDepth, basePlateToPCBSpacing]);
}


module rfidPCBSupportV2() {
    module pcbSupportCylinder() {
        cylinder(
            h = basePlateToPCBSpacing,
            r = rfidPCBHoleRadius,
            $fn = cylinderFaces
        );
    }

    module snapCircleV2() {
        difference() {
            cylinder(
                h = heightOfTopOfRFIDPCB,
                r = pcbSecuringThreadStandoff,
                $fn = cylinderFaces
            );

            cylinder(
                h = heightOfTopOfRFIDPCB,
                r = pcbSecuringThreadWidth,
                $fn = cylinderFaces
            );
        }
    }

    // Mounting Pillar 1
    translate([
        (rfidPCBWidth / 2) - rfidPCBHoleInset,
        -((rfidPCBDepth / 2) - rfidPCBHoleInset),
        0
    ])
        snapCircleV2();

    // Mounting Pillar 2
    translate([
        -((rfidPCBWidth / 2) - rfidPCBHoleInset),
        (rfidPCBDepth / 2) - rfidPCBHoleInset,
        0
    ])
        snapCircleV2();
}


// Rounded-corner rectangular plate, centred on the origin
module roundedPlate(w, d, h, r) {
    linear_extrude(h)
        offset(r = r, $fn = 48)
            square([
                w - (2 * r),
                d - (2 * r)
            ], center = true);
}


// Capsule-shaped snap ridge, total length = len, running along X
module snapRidge(len) {
    hull() {
        translate([-((len / 2) - snapBumpRadius), 0, 0])
            sphere(r = snapBumpRadius, $fn = 30);

        translate([((len / 2) - snapBumpRadius), 0, 0])
            sphere(r = snapBumpRadius, $fn = 30);
    }
}


module scannerBase() {
    // RFID base plate, tap icon debossed into the outward z=0 face
    difference() {
        roundedPlate(
            caseWidth,
            caseDepth,
            basePlateThickness,
            cornerRadius
        );

        baseDeboss();
    }

    // Case walls
    difference() {
        translate([0, 0, basePlateThickness])
            roundedPlate(
                caseWidth,
                caseDepth,
                caseHeight,
                cornerRadius
            );

        translate([
            -(rfidPCBWidth / 2),
            -(rfidPCBDepth / 2),
            basePlateThickness
        ])
            cube([
                rfidPCBWidth,
                rfidPCBDepth,
                caseHeight
            ]);

        // Mirror along Y to move USB-C along the same wall.
        scale([1, flipUSBPosition ? -1 : 1, 1])
            translate([
                (rfidPCBWidth / 2) - usbCInsetFromSide,
                (-rfidPCBDepth / 2) + usbCInsetFromBottom,
                (caseHeight + basePlateThickness) - usbCHeight
            ])
                usbCCutout();

        // The installed lid's ridges sit lidThickness/2 below the rim.
        for (sy = [-1, 1])
            translate([
                0,
                sy * (
                    (rfidPCBDepth / 2)
                    - snapBumpRadius
                    + snapGrooveDepth
                ),
                basePlateThickness + caseHeight - (lidThickness / 2)
            ])
                snapRidge(
                    snapRidgeLength + (snapGrooveClearance * 2)
                );
    }

    // Mirror along X to move mounting posts to the opposite diagonal.
    translate([0, 0, basePlateThickness])
        scale([flipMountingHoles ? -1 : 1, 1, 1])
            rfidPCBSupportV2();
}


module usbCCutout() {
    cube([
        usbCInsetFromSide + wallWidth,
        usbCWidth,
        usbCHeight
    ]);
}


// Contactless tap icon: dot + three radio-wave arcs opening to +X.
// Shifted so its bounding box is centred on the origin.
module tapIcon2D() {
    translate([-3.375, 0]) {
        circle(r = 1.7, $fn = 48);

        for (r = [3.6, 5.7, 7.8])
            intersection() {
                difference() {
                    circle(r = r + 0.65, $fn = 72);
                    circle(r = r - 0.65, $fn = 72);
                }

                polygon([
                    [0, 0],
                    [30, 30],
                    [30, -30]
                ]);
            }
    }
}


// Deboss cuts enter the outward / print-bed z=0 face.
// Mirror in X so the finished exterior reads correctly.
// Shared 2D shapes keep the cuts and inlays matched.

module lidDeboss2D() {
    mirror([1, 0, 0])
        resize([
            caseWidth * (1 - debossMargin * 2),
            0
        ], auto = true)
            text(
                "GatherMesh",
                size = 10,
                font = debossFont,
                halign = "center",
                valign = "center"
            );
}


module baseDeboss2D() {
    mirror([1, 0, 0])
        resize([
            0,
            caseDepth * (1 - debossMargin * 2)
        ], auto = true)
            tapIcon2D();
}


// Cuts overshoot slightly for clean differences.
module lidDeboss() {
    translate([0, 0, -0.01])
        linear_extrude(debossDepth + 0.01)
            lidDeboss2D();
}


module baseDeboss() {
    translate([0, 0, -0.01])
        linear_extrude(debossDepth + 0.01)
            baseDeboss2D();
}


// Black inlays, flush with the z=0 face
module lidInlay() {
    linear_extrude(debossDepth)
        lidDeboss2D();
}


module baseInlay() {
    linear_extrude(debossDepth)
        baseDeboss2D();
}


module lid() {
    // Top plate with deboss on the outward-facing z=0 side
    difference() {
        roundedPlate(
            caseWidth,
            caseDepth,
            lidThickness,
            cornerRadius
        );

        lidDeboss();
    }

    // Inner lip with per-side clearance
    lipW = rfidPCBWidth - (lipTolerance * 2);
    lipD = rfidPCBDepth - (lipTolerance * 2);

    difference() {
        translate([-lipW / 2, -lipD / 2, lidThickness])
            cube([lipW, lipD, lidThickness]);

        lidDiffWidth = lipW - (lidThickness * 2);
        lidDiffDepth = lipD - (lidThickness * 2);

        translate([
            -lidDiffWidth / 2,
            -lidDiffDepth / 2,
            lidThickness
        ])
            cube([
                lidDiffWidth,
                lidDiffDepth,
                lidThickness
            ]);

        // Mirror the matching lid opening with the base opening.
        scale([1, flipUSBPosition ? -1 : 1, 1])
            translate([
                (rfidPCBWidth / 2) - usbCInsetFromSide,
                (rfidPCBDepth / 2) - usbCWidth - usbCInsetFromBottom,
                lidThickness
            ])
                usbCCutout();
    }

    // Snap ridges on the front/back lip faces.
    // Avoid the +X face because USB-C passes through it.
    for (sy = [-1, 1])
        translate([
            0,
            sy * (
                (lipD / 2)
                - snapBumpRadius
                + snapBumpProtrusion
            ),
            lidThickness * 1.5
        ])
            snapRidge(snapRidgeLength);
}


// --- Output ---
// "all"   : both colours (export 3MF with lazy-union enabled)
// "white" : body + lid only
// "black" : both inlays only

if (part == "all" || part == "white")
    color("white") {
        translate([50, 0, 0])
            scannerBase();

        lid();
    }

if (part == "all" || part == "black")
    color("black") {
        translate([50, 0, 0])
            baseInlay();

        lidInlay();
    }