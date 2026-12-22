tolerance = 0.2;
rfidPCBWidth = 40.5;
rfidPCBDepth = 43.2;
rfidPCBHoleInset = 7.7;
rfidPCBHoleRadius = 1.55;

pcbSecuringThreadWidth = 2;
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


module rfidPCBSupport() {
    module pcbSupportCylinder() {
        cylinder(h = basePlateToPCBSpacing, r = rfidPCBHoleRadius, $fn = cylinderFaces);
    }

    module snapCircle() {
        difference() {
            union() {
                cylinder(h = heightOfTopOfRFIDPCB, r = rfidPCBHoleRadius, $fn = cylinderFaces);
                translate([0, 0, heightOfTopOfRFIDPCB]) cylinder(snapHeight, snapWidth, 0, $fn = cylinderFaces);
            }
            translate([-(snapGap / 2),-(rfidPCBHoleRadius * 1.3),0]) cube([snapGap, (rfidPCBHoleRadius * 1.3) * 2, heightOfTopOfRFIDPCB + snapHeight]);
        }
    }

    // Snap Pillar 1
    translate([(rfidPCBWidth / 2) - rfidPCBHoleInset, -((rfidPCBDepth / 2) - rfidPCBHoleInset), 0])
        snapCircle();
        
    // Snap Pillar 2
    translate([((rfidPCBWidth / 2) - rfidPCBHoleInset) * -1, ((rfidPCBDepth / 2) - rfidPCBHoleInset), 0])
        snapCircle();
        
    // Support Pillar 1
    translate([((rfidPCBWidth / 2) - rfidPCBHoleInset), ((rfidPCBDepth / 2) - rfidPCBHoleInset), 0])
        pcbSupportCylinder();
        
    // Support Pillar 2
    translate([(((rfidPCBWidth / 2) - rfidPCBHoleInset) * -1), -(((rfidPCBDepth / 2) - rfidPCBHoleInset)), 0])
        pcbSupportCylinder();
        
    // translate([pcbBraceWidth/-2,pcbBraceDepth/-2,0]) cube([pcbBraceWidth, pcbBraceDepth, basePlateToPCBSpacing]);
}

module rfidPCBSupportV2() {
    module pcbSupportCylinder() {
        cylinder(h = basePlateToPCBSpacing, r = rfidPCBHoleRadius, $fn = cylinderFaces);
    }
    
    module snapCircleV2() {
        difference() {
            cylinder(h = heightOfTopOfRFIDPCB, r = pcbSecuringThreadStandoff, $fn = cylinderFaces);
            cylinder(h = heightOfTopOfRFIDPCB, r = pcbSecuringThreadWidth, $fn = cylinderFaces);
        }
    }

    // Snap Pillar 1
    translate([(rfidPCBWidth / 2) - rfidPCBHoleInset, -((rfidPCBDepth / 2) - rfidPCBHoleInset), 0])
        snapCircleV2();
        
    // Snap Pillar 2
    translate([((rfidPCBWidth / 2) - rfidPCBHoleInset) * -1, ((rfidPCBDepth / 2) - rfidPCBHoleInset), 0])
        snapCircleV2();
        
    // Support Pillar 1
    //translate([((rfidPCBWidth / 2) - rfidPCBHoleInset), ((rfidPCBDepth / 2) - rfidPCBHoleInset), 0])
    //    pcbSupportCylinder();
        
    // Support Pillar 2
    //translate([(((rfidPCBWidth / 2) - rfidPCBHoleInset) * -1), -(((rfidPCBDepth / 2) - rfidPCBHoleInset)), 0])
    //    pcbSupportCylinder();
        
    // translate([pcbBraceWidth/-2,pcbBraceDepth/-2,0]) cube([pcbBraceWidth, pcbBraceDepth, basePlateToPCBSpacing]);
}

module scannerBase() {
    // RFID Base Plate
    translate([-(caseWidth / 2), -(caseDepth / 2), 0]) cube([caseWidth, caseDepth, basePlateThickness]);

    // Case Walls
    difference() {
        translate([-(caseWidth / 2), -(caseDepth / 2), basePlateThickness]) cube([caseWidth, caseDepth, caseHeight]);
        translate([-(rfidPCBWidth / 2), -(rfidPCBDepth / 2), basePlateThickness]) cube([rfidPCBWidth, rfidPCBDepth, caseHeight]);
        translate([(rfidPCBWidth/2)-usbCInsetFromSide, (-rfidPCBDepth/2)+usbCInsetFromBottom, (caseHeight + basePlateThickness)-usbCHeight]) usbCCutout();
    }

    // Support Structure
    translate([0, 0, basePlateThickness]) rfidPCBSupportV2();
}

module usbCCutout() {
    cube([usbCInsetFromSide + wallWidth, usbCWidth, usbCHeight]);
}

module lid() {
    translate([-caseWidth / 2, -caseDepth / 2]) cube([caseWidth, caseDepth, lidThickness]);
    difference() {
        translate([-rfidPCBWidth/2, -rfidPCBDepth/2, lidThickness]) cube([rfidPCBWidth, rfidPCBDepth, lidThickness]);
        lidDiffWidth = rfidPCBWidth - (lidThickness * 2);
        lidDiffDepth = rfidPCBDepth - (lidThickness * 2);
        translate([-lidDiffWidth/2, -lidDiffDepth/2, lidThickness]) cube([lidDiffWidth, lidDiffDepth, lidThickness]);
        translate([(rfidPCBWidth/2)-usbCInsetFromSide, (rfidPCBDepth/2) - usbCWidth - usbCInsetFromBottom, lidThickness]) usbCCutout();
    }   
}


translate([50, 0, 0]) scannerBase();
translate([0, 0, 0]) lid();