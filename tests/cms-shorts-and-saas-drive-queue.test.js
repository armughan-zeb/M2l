'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const videoStyle = require('../lib/videoStyle');

test('driveClient exposes separate Long and Shorts sheet & folder defaults', () => {
  assert.equal(driveClient.TITLES_SHEET_NAME, 'Titles & Production Queue');
  assert.equal(driveClient.VIDEOS_FOLDER_NAME, 'Longs');
  assert.equal(driveClient.LEGACY_VIDEOS_FOLDER_NAME, 'Videos');
  assert.equal(driveClient.SHORTS_TITLES_SHEET_NAME, 'Shorts Titles & Production Queue');
  assert.equal(driveClient.SHORTS_VIDEOS_FOLDER_NAME, 'Shorts');
});

test('driveQueue.buildOfflineDriveJob builds conflict-free Shorts and SaaS Presenter jobs', () => {
  const shortDocJob = driveQueue.buildOfflineDriveJob({
    channelName: 'Classic Wheels',
    rootFolderId: 'root_folder_0001',
    target: {
      channelFolder: { id: 'fld_ch_cw_0001', name: 'Classic Wheels' },
      videosFolder: { id: 'fld_cw_shorts_01', name: 'Shorts' },
      sheetFile: { id: 'sht_cw_shorts_01', name: 'Shorts Titles & Production Queue' },
      videoMode: 'shorts'
    },
    videoMode: 'shorts',
    channelDefaults: [{ channelName: 'Classic Wheels', driveFolderId: 'fld_ch_cw_0001', productionEngine: 'documentary', avgVideoLength: 10, shortsAvgVideoLength: 1 }],
    row: { rowNumber: 2, taskId: 'CWS001', title: 'Hidden Engine Secret', description: 'Quick fact', status: 'QUEUED' }
  });
  assert.equal(shortDocJob.videoMode, 'shorts');
  assert.equal(shortDocJob.isShort, true);
  assert.equal(shortDocJob.aspect, '9:16');
  assert.equal(shortDocJob.width, 1080);
  assert.equal(shortDocJob.height, 1920);
  assert.equal(shortDocJob.targetDurationMinutes, 1);
  assert.equal(shortDocJob.drive.videosFolderName, 'Shorts');
  assert.equal(shortDocJob.drive.titlesSheetName, 'Shorts Titles & Production Queue');
  const parsedShortDocStyle = videoStyle.resolveVideoStyle(shortDocJob);
  const parsedShortDocMode = videoStyle.resolveVideoMode(shortDocJob, parsedShortDocStyle);
  assert.equal(parsedShortDocStyle.style, 'documentary');
  assert.equal(parsedShortDocMode.mode, 'shorts');
  assert.equal(parsedShortDocMode.width, 1080);
  assert.equal(parsedShortDocMode.height, 1920);

  const saasShortJob = driveQueue.buildOfflineDriveJob({
    channelName: 'Vidnets Studio',
    rootFolderId: 'root_folder_0001',
    target: {
      channelFolder: { id: 'fld_ch_vs_0001', name: 'Vidnets Studio' },
      videosFolder: { id: 'fld_vs_shorts_01', name: 'Shorts' },
      sheetFile: { id: 'sht_vs_shorts_01', name: 'Shorts Titles & Production Queue' },
      videoMode: 'shorts'
    },
    videoMode: 'shorts',
    channelDefaults: [{ channelName: 'Vidnets Studio', driveFolderId: 'fld_ch_vs_0001', productionEngine: 'saas-presenter', avgVideoLength: 8 }],
    row: { rowNumber: 2, taskId: 'VSS001', title: '1-Click Auto Shorts', description: 'Demo', status: 'QUEUED' }
  });
  assert.equal(saasShortJob.productionEngine, 'saas-presenter');
  assert.equal(saasShortJob.videoStyle, 'saas-presenter');
  assert.equal(saasShortJob.voice, 'en-US-ChristopherNeural');
  assert.equal(saasShortJob.saasOptions.presenterMode, 'animated');
  assert.equal(saasShortJob.saasOptions.presenter, true);
  assert.equal(saasShortJob.videoMode, 'shorts');
  const parsedSaasStyle = videoStyle.resolveVideoStyle(saasShortJob);
  const parsedSaasMode = videoStyle.resolveVideoMode(saasShortJob, parsedSaasStyle);
  assert.equal(parsedSaasStyle.style, 'saas-presenter');
  assert.equal(parsedSaasMode.mode, 'shorts');
  assert.equal(parsedSaasMode.aspect, '9:16');

  const saasLongJob = driveQueue.buildOfflineDriveJob({
    channelName: 'Vidnets Studio',
    rootFolderId: 'root_folder_0001',
    target: {
      channelFolder: { id: 'fld_ch_vs_0001', name: 'Vidnets Studio' },
      videosFolder: { id: 'fld_vs_videos_01', name: 'Longs' },
      sheetFile: { id: 'sht_vs_long_01', name: 'Titles & Production Queue' },
      videoMode: 'long'
    },
    videoMode: 'long',
    channelDefaults: [{ channelName: 'Vidnets Studio', driveFolderId: 'fld_ch_vs_0001', productionEngine: 'saas-presenter', avgVideoLength: 8 }],
    row: { rowNumber: 2, taskId: 'VS001', title: 'Full Platform Tour', description: 'Walkthrough', status: 'QUEUED' }
  });
  assert.equal(saasLongJob.videoMode, 'long');
  assert.equal(saasLongJob.width, 1920);
  assert.equal(saasLongJob.height, 1080);
  assert.equal(saasLongJob.drive.videosFolderName, 'Longs');
  assert.equal(saasLongJob.drive.titlesSheetName, 'Titles & Production Queue');
  const parsedSaasLongStyle = videoStyle.resolveVideoStyle(saasLongJob);
  const parsedSaasLongMode = videoStyle.resolveVideoMode(saasLongJob, parsedSaasLongStyle);
  assert.equal(parsedSaasLongStyle.style, 'saas-presenter');
  assert.equal(parsedSaasLongMode.mode, 'long');
  assert.equal(parsedSaasLongMode.width, 1920);
});
